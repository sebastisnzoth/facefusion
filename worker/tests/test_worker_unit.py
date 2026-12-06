"""Unit and HTTP integration tests for DILLINGHER AI Video Studio worker.

Compatible with both `python3 -m unittest` (stdlib only) and `pytest`.
Does NOT mock or fabricate AI video outputs; tests real validation, security,
permissions, cleanup, state transitions, CLI flag construction, and safety checks.
"""

from __future__ import annotations

import json
import os
import stat
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import timedelta
from http.server import ThreadingHTTPServer
from pathlib import Path

from worker.config import EXPECTED_CONTENT_ANALYSER_HASH
from worker.facefusion_runner import (
    build_face_swapper_command,
    build_ffmpeg_scale_filter,
    build_lip_syncer_command,
    parse_tqdm_line,
    verify_content_analyser_integrity,
)
from worker.job_store import PrivateJobStore, utc_now
from worker.studio_server import StudioWorkerApp, make_handler
from worker.validation import (
    is_valid_job_id,
    parse_job_payload,
    sanitize_filename,
    validate_magic_bytes,
)

# Minimal valid binary headers for signature testing (no personal data)
SAMPLE_JPEG = b'\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9'
SAMPLE_PNG = b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01'
SAMPLE_WEBP = b'RIFF\x24\x00\x00\x00WEBPVP8 \x18\x00\x00\x00'
SAMPLE_MP4 = b'\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41'
SAMPLE_WAV = b'RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00'
SAMPLE_MP3_ID3 = b'ID3\x03\x00\x00\x00\x00\x00\x0a\xff\xfb\x90\x00\x00\x00'


class SafetyAndValidationTests(unittest.TestCase):
    def test_content_analyser_integrity_untouched(self) -> None:
        ok, crc = verify_content_analyser_integrity()
        self.assertTrue(ok, f'content_analyser hash mismatch: {crc} != {EXPECTED_CONTENT_ANALYSER_HASH}')
        self.assertEqual(crc, EXPECTED_CONTENT_ANALYSER_HASH)

    def test_magic_bytes_accept_valid_formats(self) -> None:
        self.assertTrue(validate_magic_bytes('photo', SAMPLE_JPEG).valid)
        self.assertTrue(validate_magic_bytes('photo', SAMPLE_PNG).valid)
        self.assertTrue(validate_magic_bytes('photo', SAMPLE_WEBP).valid)
        self.assertTrue(validate_magic_bytes('video', SAMPLE_MP4).valid)
        self.assertTrue(validate_magic_bytes('audio', SAMPLE_WAV).valid)
        self.assertTrue(validate_magic_bytes('audio', SAMPLE_MP3_ID3).valid)

    def test_magic_bytes_reject_spoofed_or_truncated(self) -> None:
        self.assertFalse(validate_magic_bytes('photo', b'#!/bin/sh\necho hi').valid)
        self.assertFalse(validate_magic_bytes('photo', SAMPLE_MP4).valid)
        self.assertFalse(validate_magic_bytes('video', b'not-an-mp4-container!!').valid)
        self.assertFalse(validate_magic_bytes('audio', SAMPLE_PNG).valid)
        self.assertFalse(validate_magic_bytes('photo', b'\xff\xd8').valid)

    def test_job_id_and_filename_sanitization(self) -> None:
        self.assertTrue(is_valid_job_id('550e8400-e29b-41d4-a716-446655440000'))
        self.assertFalse(is_valid_job_id('../etc/passwd'))
        self.assertFalse(is_valid_job_id('not-a-uuid'))
        self.assertEqual(sanitize_filename('../../secret photo!.jpg', 'x.jpg'), 'secret_photo_.jpg')

    def test_payload_validation_rules(self) -> None:
        base = {
            'enableFaceSwap': True,
            'faceSwapperModel': 'ghost_2_256',
            'faceSwapperWeight': 0.76,
            'enableLipSync': True,
            'lipSyncerModel': 'edtalk_256',
            'lipSyncerWeight': 0.71,
            'resolution': '1080p',
            'aspectRatio': '9:16',
            'framingMode': 'contain',
            'testClipSeconds': 3,
            'authorizedConsent': True,
        }
        parsed, err = parse_job_payload(base)
        self.assertIsNone(err)
        assert parsed is not None
        self.assertEqual((parsed['width'], parsed['height']), (1080, 1920))
        self.assertEqual(parsed['faceSwapperWeight'], 0.75)
        self.assertEqual(parsed['lipSyncerWeight'], 0.7)

        # Reject missing consent
        no_consent = {**base, 'authorizedConsent': False}
        _, err = parse_job_payload(no_consent)
        self.assertIsNotNone(err)

        # Reject no processors enabled
        none_enabled = {**base, 'enableFaceSwap': False, 'enableLipSync': False}
        _, err = parse_job_payload(none_enabled)
        self.assertIsNotNone(err)

        # Reject unknown model
        bad_model = {**base, 'faceSwapperModel': 'unknown_model'}
        _, err = parse_job_payload(bad_model)
        self.assertIsNotNone(err)

        # Reject invalid aspect ratio
        bad_aspect = {**base, 'aspectRatio': '4:3'}
        _, err = parse_job_payload(bad_aspect)
        self.assertIsNotNone(err)

    def test_cli_builders_and_filters(self) -> None:
        swap_cmd = build_face_swapper_command(
            photo_path=Path('/tmp/p.jpg'),
            target_video=Path('/tmp/v.mp4'),
            output_video=Path('/tmp/out.mp4'),
            temp_dir=Path('/tmp/t'),
            jobs_dir=Path('/tmp/j'),
            model='ghost_2_256',
            weight=0.75,
            execution_provider='cpu',
        )
        self.assertIn('headless-run', swap_cmd)
        self.assertIn('ghost_2_256', swap_cmd)
        self.assertIn('yunet', swap_cmd)
        self.assertIn('bisenet_resnet_34', swap_cmd)

        lip_cmd = build_lip_syncer_command(
            audio_path=Path('/tmp/a.wav'),
            target_video=Path('/tmp/v.mp4'),
            output_video=Path('/tmp/out.mp4'),
            temp_dir=Path('/tmp/t'),
            jobs_dir=Path('/tmp/j'),
            model='edtalk_256',
            weight=0.70,
            execution_provider='cpu',
        )
        self.assertIn('edtalk_256', lip_cmd)
        self.assertIn('uvr_mdxnet', lip_cmd)
        self.assertIn('yunet', lip_cmd)

        self.assertIn('crop=480:854', build_ffmpeg_scale_filter(480, 854, 'cover'))
        self.assertIn('pad=854:480', build_ffmpeg_scale_filter(854, 480, 'contain'))

    def test_tqdm_line_parser(self) -> None:
        parsed = parse_tqdm_line('processing:  42%|====      | 10/24 [00:12<00:16, 1.20frame/s]')
        self.assertEqual(parsed, (42, 10, 24, 'processing'))
        dl = parse_tqdm_line('downloading:  75%|=======   | 75M/100M')
        self.assertEqual(dl, (75, None, None, 'downloading'))
        self.assertIsNone(parse_tqdm_line('[FACEFUSION.CORE] unrelated info message'))


class StoreAndHttpSecurityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix='dillingher_test_')
        self.server_token = 'test-server-secret-token-123456'
        self.app = StudioWorkerApp(
            data_dir=Path(self.tmp.name),
            ttl_minutes=10,
            server_token=self.server_token,
            worker_id='test-worker',
        )
        # Note: Do not start background inference thread for pure API/security tests
        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), make_handler(self.app))
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.tmp.cleanup()

    def _req(
        self,
        method: str,
        path: str,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
        include_server_auth: bool = True,
    ) -> tuple[int, dict[str, str], bytes]:
        hdrs = dict(headers or {})
        if include_server_auth:
            hdrs['Authorization'] = f'Bearer {self.server_token}'
        req = urllib.request.Request(
            f'http://127.0.0.1:{self.port}{path}',
            data=body,
            headers=hdrs,
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, dict(resp.headers.items()), resp.read()
        except urllib.error.HTTPError as err:
            return err.code, dict(err.headers.items()), err.read()

    def test_full_upload_privacy_and_cleanup_lifecycle(self) -> None:
        # 1. Server token required
        code, _, _ = self._req('GET', '/api/health', include_server_auth=False)
        self.assertEqual(code, 401)

        code, _, raw = self._req('GET', '/api/health')
        self.assertEqual(code, 200)
        health = json.loads(raw)
        self.assertTrue(health['safetyControls']['facefusionContentAnalyserIntact'])
        self.assertTrue(health['safetyControls']['simulatedStatesDisabled'])

        # 2. Create private job
        payload = json.dumps({
            'enableFaceSwap': True,
            'faceSwapperModel': 'ghost_2_256',
            'faceSwapperWeight': 0.75,
            'enableLipSync': True,
            'lipSyncerModel': 'edtalk_256',
            'lipSyncerWeight': 0.70,
            'resolution': '480p',
            'aspectRatio': '16:9',
            'framingMode': 'cover',
            'testClipSeconds': 2,
            'authorizedConsent': True,
        }).encode('utf-8')
        code, _, raw = self._req('POST', '/api/jobs', payload, {'Content-Type': 'application/json'})
        self.assertEqual(code, 201)
        created = json.loads(raw)
        job_id = created['id']
        job_token = created['accessToken']
        self.assertEqual(created['status'], 'archivo_recibido')

        # 3. Verify directory permissions are strictly 0700 (owner only)
        job_dir = self.app.store.list_job_dir(job_id)
        mode = stat.S_IMODE(os.stat(job_dir).st_mode)
        self.assertEqual(mode, 0o700)

        # 4. Reject access without job token or with wrong token
        code, _, _ = self._req('GET', f'/api/jobs/{job_id}')
        self.assertEqual(code, 401)
        code, _, _ = self._req('GET', f'/api/jobs/{job_id}', headers={'X-Job-Token': 'wrong-token-value-12345678'})
        self.assertEqual(code, 401)

        # 5. Reject spoofed binary upload
        code, _, _ = self._req(
            'PUT',
            f'/api/jobs/{job_id}/upload?kind=photo',
            b'<html>not a jpeg</html>',
            {'X-Job-Token': job_token, 'X-File-Name': 'artist.jpg', 'Content-Length': '23'},
        )
        self.assertEqual(code, 422)

        # 6. Upload valid photo, video, and audio headers
        for kind, fname, data in (
            ('photo', 'artist.jpg', SAMPLE_JPEG),
            ('video', 'clip.mp4', SAMPLE_MP4),
            ('audio', 'track.wav', SAMPLE_WAV),
        ):
            code, _, up_raw = self._req(
                'PUT',
                f'/api/jobs/{job_id}/upload?kind={kind}',
                data,
                {
                    'X-Job-Token': job_token,
                    'X-File-Name': fname,
                    'Content-Length': str(len(data)),
                },
            )
            self.assertEqual(code, 200, f'Upload failed for {kind}: {up_raw!r}')

        # Verify file permissions are 0600
        photo_file = job_dir / 'source_photo.jpg'
        self.assertEqual(stat.S_IMODE(os.stat(photo_file).st_mode), 0o600)

        # Regression: a rejected spoofed re-upload must NOT overwrite or delete the valid photo
        code, _, _ = self._req(
            'PUT',
            f'/api/jobs/{job_id}/upload?kind=photo',
            b'not-a-valid-image-payload',
            {'X-Job-Token': job_token, 'X-File-Name': 'evil.jpg', 'Content-Length': '25'},
        )
        self.assertEqual(code, 422)
        self.assertTrue(photo_file.is_file())
        self.assertEqual(photo_file.read_bytes(), SAMPLE_JPEG)

        # 7. Start job -> validando_archivos -> en_cola
        code, _, st_raw = self._req('POST', f'/api/jobs/{job_id}/start', b'{}', {'X-Job-Token': job_token})
        self.assertEqual(code, 200)
        job_view = json.loads(st_raw)
        self.assertEqual(job_view['status'], 'en_cola')
        statuses = [ev['status'] for ev in job_view['events']]
        self.assertIn('archivo_recibido', statuses)
        self.assertIn('validando_archivos', statuses)
        self.assertIn('en_cola', statuses)

        # 8. Delete job immediately -> verify all files purged from disk
        code, _, del_raw = self._req('DELETE', f'/api/jobs/{job_id}', headers={'X-Job-Token': job_token})
        self.assertEqual(code, 200)
        self.assertGreaterEqual(json.loads(del_raw)['deletedObjects'], 3)
        self.assertFalse(job_dir.exists())

        # Subsequent GET returns 404
        code, _, _ = self._req('GET', f'/api/jobs/{job_id}', headers={'X-Job-Token': job_token})
        self.assertEqual(code, 404)

    def test_ttl_automatic_expiration_cleanup(self) -> None:
        store = PrivateJobStore(Path(self.tmp.name) / 'ttl_test', ttl_minutes=5)
        created = store.create_job({'test': True})
        job_id = created['id']
        p = store.save_file_path(job_id, 'photo', 'jpg')
        p.write_bytes(SAMPLE_JPEG)
        self.assertTrue(p.is_file())

        # Before expiry: nothing deleted
        stats_before = store.cleanup_expired(now=utc_now())
        self.assertEqual(stats_before['deletedJobs'], 0)
        self.assertTrue(p.is_file())

        # After expiry: automatically deleted
        stats_after = store.cleanup_expired(now=utc_now() + timedelta(minutes=6))
        self.assertEqual(stats_after['deletedJobs'], 1)
        self.assertEqual(stats_after['deletedObjects'], 1)
        self.assertFalse(p.exists())
        self.assertFalse(store.list_job_dir(job_id).exists())


if __name__ == '__main__':
    unittest.main()

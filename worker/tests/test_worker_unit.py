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

    def test_chunked_upload_over_4_5mb_with_sha256(self) -> None:
        import hashlib

        body = json.dumps({
            'enableFaceSwap': False,
            'enableLipSync': True,
            'lipSyncerModel': 'edtalk_256',
            'lipSyncerWeight': 0.7,
            'resolution': '480p',
            'aspectRatio': '16:9',
            'framingMode': 'cover',
            'testClipSeconds': 3,
            'authorizedConsent': True,
        }).encode('utf-8')
        code, _, raw = self._req('POST', '/api/jobs', body, {'Content-Type': 'application/json'})
        self.assertEqual(code, 201)
        created = json.loads(raw)
        job_id = created['id']
        job_token = created['accessToken']

        # Build a 5.25 MB valid-header MP4 payload (exceeds Vercel Hobby 4.5 MB limit)
        payload = SAMPLE_MP4 + (b'\x00\x01\x02\x03\x04\x05\x06\x07' * (688 * 1024))
        self.assertGreater(len(payload), int(5.0 * 1024 * 1024))
        expected_full_sha = hashlib.sha256(payload).hexdigest()

        chunk_size = 2 * 1024 * 1024  # 2 MB chunks -> 3 chunks
        chunks = [payload[i : i + chunk_size] for i in range(0, len(payload), chunk_size)]
        self.assertEqual(len(chunks), 3)
        upload_id = 'testchunkupload01'

        # Reject corrupted SHA-256 on chunk 0
        bad_code, _, bad_raw = self._req(
            'PUT',
            f'/api/jobs/{job_id}/upload?kind=video',
            chunks[0],
            {
                'X-Job-Token': job_token,
                'X-File-Name': 'large_clip.mp4',
                'X-Upload-Id': upload_id,
                'X-Chunk-Index': '0',
                'X-Total-Chunks': '3',
                'X-Chunk-Sha256': '0' * 64,
                'Content-Length': str(len(chunks[0])),
            },
        )
        self.assertEqual(bad_code, 422)
        self.assertIn(b'CHUNK_HASH_MISMATCH', bad_raw)

        # Reject spoofed magic bytes on chunk 0
        spoof_data = b'THIS_IS_NOT_AN_MP4_FILE_HEADER_AT_ALL'
        sp_code, _, _ = self._req(
            'PUT',
            f'/api/jobs/{job_id}/upload?kind=video',
            spoof_data,
            {
                'X-Job-Token': job_token,
                'X-File-Name': 'evil.mp4',
                'X-Upload-Id': 'spoofupload12345',
                'X-Chunk-Index': '0',
                'X-Total-Chunks': '2',
                'X-Chunk-Sha256': hashlib.sha256(spoof_data).hexdigest(),
                'Content-Length': str(len(spoof_data)),
            },
        )
        self.assertEqual(sp_code, 422)

        # Upload all 3 valid chunks with exact SHA-256
        last_resp = {}
        for idx, ch in enumerate(chunks):
            c_code, _, c_raw = self._req(
                'PUT',
                f'/api/jobs/{job_id}/upload?kind=video',
                ch,
                {
                    'X-Job-Token': job_token,
                    'X-File-Name': 'large_clip.mp4',
                    'X-Upload-Id': upload_id,
                    'X-Chunk-Index': str(idx),
                    'X-Total-Chunks': str(len(chunks)),
                    'X-Chunk-Sha256': hashlib.sha256(ch).hexdigest(),
                    'Content-Length': str(len(ch)),
                },
            )
            self.assertEqual(c_code, 200, f'Chunk {idx} failed: {c_raw!r}')
            last_resp = json.loads(c_raw)
            if idx < len(chunks) - 1:
                self.assertTrue(last_resp['partial'])
                self.assertFalse(last_resp['uploaded'])

        self.assertTrue(last_resp['uploaded'])
        self.assertEqual(last_resp['bytes'], len(payload))
        self.assertEqual(last_resp['chunks'], 3)

        job_dir = self.app.store.list_job_dir(job_id)
        assembled = job_dir / 'target_video.mp4'
        self.assertTrue(assembled.is_file())
        self.assertEqual(stat.S_IMODE(os.stat(assembled).st_mode), 0o600)
        self.assertEqual(hashlib.sha256(assembled.read_bytes()).hexdigest(), expected_full_sha)
        # Temporary .chunks_* staging directory must be cleaned up
        self.assertEqual(list(job_dir.glob('.chunks_*')), [])

        # Clean up
        code, _, _ = self._req('DELETE', f'/api/jobs/{job_id}', headers={'X-Job-Token': job_token})
        self.assertEqual(code, 200)

    def test_direct_hmac_signed_upload_cors_and_range_download(self) -> None:
        import base64
        import hashlib
        import hmac
        import time

        def sign(action: str, jid: str, kind: str, exp: int) -> str:
            digest = hmac.new(
                self.server_token.encode('utf-8'),
                f'{action}:{jid}:{kind}:{exp}'.encode('utf-8'),
                hashlib.sha256,
            ).digest()
            return base64.urlsafe_b64encode(digest).decode('ascii').rstrip('=')

        self.app.cors_origins = ['https://dillingher-video-studio.vercel.app']
        body = json.dumps({
            'enableFaceSwap': True,
            'faceSwapperModel': 'ghost_2_256',
            'faceSwapperWeight': 0.75,
            'enableLipSync': False,
            'resolution': '480p',
            'aspectRatio': '16:9',
            'framingMode': 'cover',
            'authorizedConsent': True,
        }).encode('utf-8')
        code, _, raw = self._req('POST', '/api/jobs', body, {'Content-Type': 'application/json'})
        self.assertEqual(code, 201)
        created = json.loads(raw)
        job_id = created['id']
        job_token = created['accessToken']

        # Expired signature rejected without Bearer header
        expired = int(time.time()) - 10
        bad_sig = sign('upload', job_id, 'photo', expired)
        c_exp, _, _ = self._req(
            'PUT',
            f'/api/jobs/{job_id}/upload?kind=photo&exp={expired}&sig={bad_sig}',
            SAMPLE_JPEG,
            {'X-Job-Token': job_token, 'Content-Length': str(len(SAMPLE_JPEG))},
            include_server_auth=False,
        )
        self.assertEqual(c_exp, 401)

        # Valid HMAC signature succeeds WITHOUT Bearer token and emits strict CORS header
        future = int(time.time()) + 300
        ok_sig = sign('upload', job_id, 'photo', future)
        c_ok, hdrs_ok, _ = self._req(
            'PUT',
            f'/api/jobs/{job_id}/upload?kind=photo&exp={future}&sig={ok_sig}',
            SAMPLE_JPEG,
            {
                'X-Job-Token': job_token,
                'X-File-Name': 'direct.jpg',
                'Origin': 'https://dillingher-video-studio.vercel.app',
                'Content-Length': str(len(SAMPLE_JPEG)),
            },
            include_server_auth=False,
        )
        self.assertEqual(c_ok, 200)
        self.assertEqual(
            hdrs_ok.get('Access-Control-Allow-Origin') or hdrs_ok.get('access-control-allow-origin'),
            'https://dillingher-video-studio.vercel.app',
        )

        # Unlisted origin gets NO CORS header
        c_opt, hdrs_opt, _ = self._req(
            'OPTIONS',
            f'/api/jobs/{job_id}/upload',
            headers={'Origin': 'https://evil.example.com'},
            include_server_auth=False,
        )
        self.assertEqual(c_opt, 204)
        self.assertIsNone(hdrs_opt.get('Access-Control-Allow-Origin'))

        # Simulate completed MP4 output on disk to verify HTTP Range 206 + HMAC download
        out_path = self.app.store.list_job_dir(job_id) / 'output.mp4'
        out_bytes = SAMPLE_MP4 + b'0123456789ABCDEF' * 16
        out_path.write_bytes(out_bytes)
        self.app.store.update_state(
            job_id,
            status='completado',
            progress=100,
            detail='Listo',
            output_path=str(out_path),
            output_size_bytes=len(out_bytes),
        )
        dl_sig = sign('download', job_id, 'output', future)
        c_rng, hdrs_rng, part = self._req(
            'GET',
            f'/api/jobs/{job_id}/download?exp={future}&sig={dl_sig}',
            headers={'X-Job-Token': job_token, 'Range': 'bytes=0-15'},
            include_server_auth=False,
        )
        self.assertEqual(c_rng, 206)
        self.assertEqual(part, out_bytes[:16])
        self.assertIn(f'bytes 0-15/{len(out_bytes)}', hdrs_rng.get('Content-Range', ''))

        self._req('DELETE', f'/api/jobs/{job_id}', headers={'X-Job-Token': job_token})

    def test_pull_worker_client_chunked_protocol(self) -> None:
        import hashlib
        from http.server import BaseHTTPRequestHandler
        from worker.pull_worker import StudioPullClient

        state = {'heartbeats': 0, 'chunks': {}, 'updates': []}
        expected_tok = 'pull-secret-token-1234567890'

        class MockCoordinator(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_POST(self):
                if self.headers.get('Authorization') != f'Bearer {expected_tok}':
                    self.send_response(401)
                    self.end_headers()
                    return
                n = int(self.headers.get('Content-Length') or '0')
                body = json.loads(self.rfile.read(n).decode('utf-8')) if n else {}
                if self.path == '/api/worker/heartbeat':
                    state['heartbeats'] += 1
                    resp = {'ok': True}
                elif self.path == '/api/worker/claim':
                    resp = {'job': {'id': '11111111-1111-4111-8111-111111111111', 'config': {}}}
                elif self.path == '/api/worker/update':
                    state['updates'].append(body)
                    resp = {'ok': True}
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                raw = json.dumps(resp).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_PUT(self):
                if self.headers.get('Authorization') != f'Bearer {expected_tok}':
                    self.send_response(401)
                    self.end_headers()
                    return
                n = int(self.headers.get('Content-Length') or '0')
                data = self.rfile.read(n)
                sha = self.headers.get('X-Chunk-Sha256')
                if sha and hashlib.sha256(data).hexdigest() != sha:
                    self.send_response(422)
                    self.end_headers()
                    return
                idx = int(self.headers.get('X-Chunk-Index', '0'))
                state['chunks'][idx] = data
                raw = b'{"ok":true}'
                self.send_response(200)
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        srv = ThreadingHTTPServer(('127.0.0.1', 0), MockCoordinator)
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        try:
            url = f'http://127.0.0.1:{srv.server_address[1]}'
            client = StudioPullClient(url, expected_tok, 'unit-pull-worker')
            client.heartbeat({'executionProvider': 'cpu', 'ready': True, 'ffmpeg': True}, None)
            self.assertEqual(state['heartbeats'], 1)
            job = client.claim()
            self.assertIsNotNone(job)

            # Upload a 1.3 MB file with 512 KB chunkSizeBytes -> 3 SHA-256 verified chunks
            mp4_file = Path(self.tmp.name) / 'pull_out.mp4'
            raw_mp4 = SAMPLE_MP4 + (b'\xAA\xBB\xCC\xDD' * (340 * 1024))
            mp4_file.write_bytes(raw_mp4)
            client.upload_output(
                job['id'],
                {'strategy': 'worker_artifact_chunked', 'url': '/api/worker/artifact?jobId=test&kind=output', 'chunkSizeBytes': 512 * 1024},
                mp4_file,
            )
            self.assertEqual(len(state['chunks']), 3)
            reassembled = b''.join(state['chunks'][i] for i in sorted(state['chunks']))
            self.assertEqual(reassembled, raw_mp4)

            client.update(job['id'], 'completado', 100, 'OK', output_ready=True, purge_inputs=True)
            self.assertEqual(len(state['updates']), 1)
            self.assertTrue(state['updates'][0]['purgeInputs'])
        finally:
            srv.shutdown()
            srv.server_close()


    def test_completed_job_reports_completado_and_records_evidence(self) -> None:
        """Regression: a job that really finished must not be marked as error.

        `process_claimed_job` used to index the `PipelineResult` dataclass like a dict at the
        very last step, raising TypeError AFTER a successful upload and reporting the job as
        `error`. This test would have caught it.
        """
        from unittest import mock

        import worker.pull_worker as pull_worker
        from worker.facefusion_runner import PipelineResult

        job_id = '22222222-2222-4222-8222-222222222222'
        tmp_root = Path(tempfile.mkdtemp(prefix='dillingher-regression-'))
        evidence_dir = tmp_root / 'evidence'

        class FakeClient:
            worker_id = 'ci-regression-worker'

            def __init__(self) -> None:
                self.updates: list = []
                self.uploads: list = []

            def heartbeat(self, *args, **kwargs) -> None:
                return None

            def update(self, job_id_arg, status, progress, detail, **kwargs) -> None:
                self.updates.append({'status': status, 'progress': progress, **kwargs})

            def download_input(self, spec, dest: Path) -> int:
                payload = b'fake-source-bytes'
                Path(dest).parent.mkdir(parents=True, exist_ok=True)
                Path(dest).write_bytes(payload)
                return len(payload)

            def upload_output(self, job_id_arg, output_spec, mp4_path: Path) -> None:
                self.uploads.append({'job': job_id_arg, 'size': Path(mp4_path).stat().st_size})

        def fake_pipeline(**kwargs) -> PipelineResult:
            output = Path(kwargs['output_mp4_path'])
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_bytes(b'\x00\x00\x00\x18ftypmp42' + b'x' * 4096)
            return PipelineResult(
                output_path=output,
                size_bytes=output.stat().st_size,
                width=854,
                height=480,
                duration_sec=3.0,
                fps=25.0,
                video_codec='h264',
                audio_codec='aac',
                detection_summary={'faces': 1},
                execution_provider='cpu',
            )

        class AlwaysValid:
            valid = True
            reason = ''
            detected_format = 'video/mp4'

        job = {
            'id': job_id,
            'config': {'clipSeconds': 3, 'resolution': '480p'},
            'inputs': {
                'video': {'url': 'https://example.invalid/video.mp4', 'filename': 'input.mp4'},
                'photo': {'url': 'https://example.invalid/photo.jpg', 'filename': 'input.jpg'},
                'audio': {'url': 'https://example.invalid/audio.mp3', 'filename': 'input.mp3'},
            },
            'outputUpload': {'strategy': 'worker_artifact_chunked', 'url': '/api/worker/artifact'},
        }
        client = FakeClient()

        with mock.patch.object(pull_worker, 'run_studio_pipeline', fake_pipeline), \
                mock.patch.object(pull_worker, 'validate_file_on_disk', lambda kind, path: AlwaysValid()), \
                mock.patch.object(pull_worker, 'EVIDENCE_DIR', evidence_dir):
            ok = pull_worker.process_claimed_job(
                client, job, {'executionProvider': 'cpu'}, None
            )

        self.assertTrue(ok, 'un trabajo completado debe informarse como exitoso')
        self.assertEqual(client.updates[-1]['status'], 'completado')
        # StudioPullClient translates these snake_case kwargs to the API payload keys.
        self.assertEqual(client.updates[-1]['output_size_bytes'], 12 + 4096)
        self.assertTrue(client.updates[-1]['output_ready'])
        self.assertEqual(len(client.uploads), 1, 'el MP4 debe subirse exactamente una vez')
        self.assertNotIn(
            'error',
            [u['status'] for u in client.updates],
            'un trabajo completado no debe emitir ningún estado de error',
        )

        summary = evidence_dir / 'worker-evidence.json'
        self.assertTrue(summary.is_file(), 'debe registrarse evidencia verificable del trabajo')
        records = json.loads(summary.read_text(encoding='utf-8'))
        self.assertEqual(records[0]['outcome'], 'completado')
        self.assertEqual(records[0]['jobId'], job_id)
        self.assertEqual(len(records[0]['sha256']), 64)

if __name__ == '__main__':
    unittest.main()

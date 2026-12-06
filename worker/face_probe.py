"""Isolated subprocess probe using FaceFusion's real YuNet face detector (MIT).

Runs inside a short-lived Python subprocess so ONNX Runtime frees all memory/VRAM
before facefusion.py headless-run starts.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict, List

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


def detect_in_inputs(
    photo_path: str | None,
    video_path: str,
    execution_provider: str,
    download_providers: List[str],
    min_score: float = 0.45,
) -> Dict[str, Any]:
    import cv2  # type: ignore[import-not-found]
    from facefusion import face_detector, process_manager, state_manager
    from facefusion.face_helper import apply_nms, get_nms_threshold
    from facefusion.vision import read_static_image

    process_manager.start()
    state_manager.init_item('execution_device_ids', [0])
    state_manager.init_item('execution_providers', [execution_provider])
    state_manager.init_item('download_providers', download_providers)
    state_manager.init_item('log_level', 'warn')
    state_manager.init_item('face_detector_angles', [0])
    state_manager.init_item('face_detector_model', 'yunet')
    state_manager.init_item('face_detector_size', '640x640')
    state_manager.init_item('face_detector_margin', [0, 0, 0, 0])
    state_manager.init_item('face_detector_score', min_score)

    if not face_detector.pre_check():
        process_manager.end()
        return {
            'ok': False,
            'error': 'No se pudo descargar o validar el modelo de detección facial YuNet (MIT).',
        }

    result: Dict[str, Any] = {
        'ok': True,
        'detector': 'yunet',
        'detector_license': 'MIT',
        'photo_faces': None,
        'photo_max_score': None,
        'video_sampled_frames': 0,
        'video_frames_with_faces': 0,
        'video_max_faces': 0,
        'video_max_score': 0.0,
    }

    try:
        if photo_path:
            img = read_static_image(photo_path)
            if img is None:
                return {'ok': False, 'error': 'No se pudo decodificar la fotografía del artista.'}
            boxes, scores, _ = face_detector.detect_with_yunet(img, '640x640')
            keep = apply_nms(boxes, scores, min_score, get_nms_threshold('yunet', [0]))
            result['photo_faces'] = len(keep)
            result['photo_max_score'] = round(max((float(scores[i]) for i in keep), default=0.0), 4)
            if len(keep) == 0:
                return {
                    **result,
                    'ok': False,
                    'error': 'No se detectó ningún rostro nítido en la fotografía del artista. Probá con una foto frontal bien iluminada.',
                }

        cap = cv2.VideoCapture(video_path)
        if not cap.isOpened():
            return {**result, 'ok': False, 'error': 'OpenCV no pudo abrir el video MP4 objetivo.'}

        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        if total_frames <= 1:
            sample_indices = [0]
        else:
            step = max(1, total_frames // 5)
            sample_indices = sorted(set(list(range(0, total_frames, step))[:5]))

        for idx in sample_indices:
            cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
            ok, frame = cap.read()
            if not ok or frame is None:
                continue
            result['video_sampled_frames'] += 1
            boxes, scores, _ = face_detector.detect_with_yunet(frame, '640x640')
            keep = apply_nms(boxes, scores, min_score, get_nms_threshold('yunet', [0]))
            if len(keep) > 0:
                result['video_frames_with_faces'] += 1
                result['video_max_faces'] = max(result['video_max_faces'], len(keep))
                top_score = max(float(scores[i]) for i in keep)
                result['video_max_score'] = round(max(result['video_max_score'], top_score), 4)
        cap.release()

        if result['video_sampled_frames'] == 0:
            return {**result, 'ok': False, 'error': 'No se pudieron leer cuadros del video MP4.'}

        if result['video_frames_with_faces'] == 0:
            return {
                **result,
                'ok': False,
                'error': 'No se detectó ningún rostro en los cuadros muestreados del video MP4 objetivo.',
            }

        return result
    finally:
        face_detector.clear_inference_pool()
        process_manager.end()


def main() -> int:
    parser = argparse.ArgumentParser(description='Real YuNet face detection probe via FaceFusion.')
    parser.add_argument('--photo', default=None)
    parser.add_argument('--video', required=True)
    parser.add_argument('--provider', default='cpu')
    parser.add_argument('--download-providers', nargs='+', default=['github', 'huggingface'])
    args = parser.parse_args()

    output = detect_in_inputs(
        photo_path=args.photo,
        video_path=args.video,
        execution_provider=args.provider,
        download_providers=args.download_providers,
    )
    print(json.dumps(output, ensure_ascii=False))
    return 0 if output.get('ok') else 2


if __name__ == '__main__':
    raise SystemExit(main())

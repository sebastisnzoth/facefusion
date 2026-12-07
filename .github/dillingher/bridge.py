#!/usr/bin/env python3
"""DILLINGHER Kaggle bridge.

Runs one authorized Kaggle operation per invocation and writes a machine readable
report into ``reports/kaggle/`` so the result can be committed back to the branch
(GitHub Actions logs are not always retrievable from a restricted network).

Operations
----------
status            Inspect real Kaggle kernel states, versions and outputs.
prepare-models    Push/run the CPU model-preparation notebook (guarded against duplicates).
validate-models   Download prep output, verify integrity, publish/refresh the private dataset.
save-worker       Upload the GPU worker notebook version without running it.
run-worker        Push the GPU worker notebook (requires a ready model source).
verify-worker     Read worker status/outputs and collect the evidence files.
e2e               Full end-to-end: dispatch worker with E2E mode and collect evidence.

Design rules
------------
* Never fabricate a state: every field comes from the Kaggle API/CLI output.
* Never create duplicated Kaggle runs: a QUEUED/RUNNING kernel aborts the operation.
* Never print tokens: the access token is only read from the environment.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
REPORT_DIR = REPO_ROOT / 'reports' / 'kaggle'
NOTEBOOK_DIR = REPO_ROOT / 'notebooks'

OWNER = 'sebastianzoth'
PREP_KERNEL = f'{OWNER}/dillingher-preparar-modelos'
WORKER_KERNEL = f'{OWNER}/dillingher-video'
MODEL_DATASET = f'{OWNER}/dillingher-model-cache'

PREP_NOTEBOOK = 'Dillingher_Preparar_Modelos.ipynb'
WORKER_NOTEBOOK = 'Dillingher_Kaggle_Worker.ipynb'
GPU_KERNEL = f'{OWNER}/dillingher-gpu-aceptacion'
GPU_NOTEBOOK = 'Dillingher_Kaggle_GPU_Acceptance.ipynb'

RUNNING_STATES = {'QUEUED', 'RUNNING'}
STATUS_RE = re.compile(r'KernelWorkerStatus\.([A-Z_]+)')


class BridgeError(RuntimeError):
    """A real, reportable failure (never a simulated one)."""


def now() -> str:
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def log(message: str) -> None:
    print(f'[bridge] {message}', flush=True)


def kaggle(*args: str, check: bool = True, timeout: int = 600) -> subprocess.CompletedProcess:
    cmd = ['kaggle', *args]
    log('kaggle ' + ' '.join(args))
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    if check and proc.returncode != 0:
        raise BridgeError(
            f'kaggle {" ".join(args)} failed with exit {proc.returncode}: '
            f'{(proc.stderr or proc.stdout).strip()[:600]}'
        )
    return proc


def kernel_status(slug: str) -> dict:
    """Return the real worker status of a kernel (owner/kernel)."""
    try:
        proc = kaggle('kernels', 'status', slug, check=False, timeout=120)
        out = f'{proc.stdout}\n{proc.stderr}'
        match = STATUS_RE.search(out)
        state = match.group(1) if match else 'UNKNOWN'
        return {
            'kernel': slug,
            'state': state,
            'exitCode': proc.returncode,
            'raw': out.strip()[:500],
        }
    except subprocess.TimeoutExpired:
        return {'kernel': slug, 'state': 'UNKNOWN', 'exitCode': -1, 'raw': 'timeout'}


def kernel_files(slug: str) -> list:
    proc = kaggle('kernels', 'files', slug, check=False, timeout=180)
    lines = []
    for line in proc.stdout.splitlines():
        line = line.strip()
        # Drop CLI noise (outdated-version warnings, separators) so only real file
        # names are reported as outputs.
        if not line or line.lower().startswith(('warning', 'traceback')) or set(line) <= {'-', ' '}:
            continue
        lines.append(line)
    return lines[:80]


def dataset_exists(slug: str) -> bool:
    proc = kaggle('datasets', 'files', slug, check=False, timeout=120)
    return proc.returncode == 0


def patch_notebook(notebook: str, branch: str, extra: dict | None = None) -> Path:
    """Copy a notebook to a temp dir, pin the git branch and inject constants."""
    src = NOTEBOOK_DIR / notebook
    if not src.is_file():
        raise BridgeError(f'notebook not found: {src}')
    data = json.loads(src.read_text(encoding='utf-8'))
    if data.get('nbformat') != 4:
        raise BridgeError(f'{notebook} is not nbformat 4')
    for cell in data['cells']:
        if cell.get('cell_type') != 'code':
            continue
        source = ''.join(cell.get('source', []))
        source = re.sub(r"^branch = '.*'$", f"branch = '{branch}'", source, flags=re.MULTILINE)
        for key, value in (extra or {}).items():
            source = re.sub(
                rf'^{re.escape(key)} = .*$',
                f'{key} = {value!r}',
                source,
                flags=re.MULTILINE,
            )
        cell['source'] = source.splitlines(keepends=True)
        # Refuse to ship a notebook cell that does not compile.
        try:
            compile(''.join(cell['source']), notebook, 'exec')
        except SyntaxError as exc:  # pragma: no cover - guard only
            raise BridgeError(f'{notebook} cell failed to compile: {exc}') from exc
    workdir = Path(tempfile.mkdtemp(prefix='dillingher-kernel-'))
    (workdir / notebook).write_text(json.dumps(data, indent=1), encoding='utf-8')
    return workdir


def kernel_metadata(workdir: Path, slug: str, notebook: str, title: str, *, gpu: bool, sources: list) -> None:
    meta = {
        'id': slug,
        'title': title,
        'code_file': notebook,
        'language': 'python',
        'kernel_type': 'notebook',
        'is_private': True,
        'enable_gpu': gpu,
        'enable_internet': True,
        'dataset_sources': sources,
        'competition_sources': [],
        'kernel_sources': [],
        'model_sources': [],
    }
    (workdir / 'kernel-metadata.json').write_text(json.dumps(meta, indent=2), encoding='utf-8')


# --------------------------------------------------------------------------- ops

def op_status(branch: str) -> dict:
    prep = kernel_status(PREP_KERNEL)
    worker = kernel_status(WORKER_KERNEL)
    gpu = kernel_status(GPU_KERNEL)
    result = {
        'prep': prep,
        'worker': worker,
        'gpuAcceptance': gpu,
        'prepFiles': kernel_files(PREP_KERNEL),
        'workerFiles': kernel_files(WORKER_KERNEL) if worker['state'] != 'UNKNOWN' else [],
        'gpuFiles': kernel_files(GPU_KERNEL) if gpu['state'] != 'UNKNOWN' else [],
        'modelDataset': {
            'slug': MODEL_DATASET,
            'exists': dataset_exists(MODEL_DATASET),
        },
        'conclusion': {},
    }
    # Explicit, evidence based conclusion (no guessing).
    for name, st in (('prep', prep), ('worker', worker), ('gpu-acceptance', gpu)):
        if st['state'] in RUNNING_STATES:
            result['conclusion'][name] = f'En ejecucion/cola real: {st["state"]}. No lanzar otra version.'
        elif st['state'] == 'COMPLETE':
            result['conclusion'][name] = 'Ultima version terminada correctamente.'
        elif st['state'] == 'ERROR':
            result['conclusion'][name] = 'Ultima version fallo: consultar verify-worker / log de Kaggle.'
        else:
            result['conclusion'][name] = f'Estado no concluyente: {st["state"]}.'
    result['conclusion']['models'] = (
        'Dataset privado de modelos disponible.'
        if result['modelDataset']['exists']
        else 'Dataset privado de modelos ausente: ejecutar validate-models tras COMPLETE.'
    )
    return result


def op_prepare_models(branch: str, force: bool = False) -> dict:
    current = kernel_status(PREP_KERNEL)
    if current['state'] in RUNNING_STATES and not force:
        return {
            'skipped': True,
            'reason': f'La preparacion ya esta {current["state"]}; no se crea una ejecucion duplicada.',
            'prep': current,
        }
    workdir = patch_notebook(PREP_NOTEBOOK, branch)
    kernel_metadata(
        workdir,
        PREP_KERNEL,
        PREP_NOTEBOOK,
        'Dillingher Preparar Modelos',
        gpu=False,
        sources=[],
    )
    proc = kaggle('kernels', 'push', '-p', str(workdir), check=False, timeout=900)
    after = kernel_status(PREP_KERNEL)
    return {
        'pushed': proc.returncode == 0,
        'stdout': (proc.stdout or '').strip()[:1500],
        'stderr': (proc.stderr or '').strip()[:1500],
        'stateAfterPush': after,
        'note': 'QUEUED significa encolado real en Kaggle, no ejecucion.',
    }


def op_validate_models(branch: str, publish: bool = True) -> dict:
    st = kernel_status(PREP_KERNEL)
    if st['state'] != 'COMPLETE':
        raise BridgeError(
            f'La preparacion no esta COMPLETE (estado real: {st["state"]}). '
            'No se puede validar ni publicar el cache de modelos.'
        )
    outdir = Path(tempfile.mkdtemp(prefix='dillingher-prep-output-'))
    kaggle('kernels', 'output', PREP_KERNEL, '-p', str(outdir), check=False, timeout=1800)
    files = sorted(p for p in outdir.rglob('*') if p.is_file())
    report = {'outputDir': str(outdir), 'fileCount': len(files), 'files': [], 'publish': None}
    import hashlib

    total = 0
    for path in files:
        size = path.stat().st_size
        total += size
        report['files'].append(
            {
                'path': str(path.relative_to(outdir)),
                'size': size,
                'sha256': hashlib.sha256(path.read_bytes()).hexdigest() if size < 400 * 1024 * 1024 else 'skipped',
            }
        )
    report['totalBytes'] = total
    onnx = [f for f in report['files'] if f['path'].endswith('.onnx')]
    report['onnxCount'] = len(onnx)
    report['verified'] = bool(onnx) and all(f['size'] > 0 for f in onnx)
    if not report['verified']:
        report['error'] = 'No se encontraron modelos ONNX validos en la salida de la preparacion.'
        return report

    if publish:
        cache = next((p for p in outdir.rglob('dillingher_model_cache') if p.is_dir()), None)
        if cache is None:
            report['publish'] = {'ok': False, 'error': 'dillingher_model_cache no esta en la salida.'}
            return report
        staging = Path(tempfile.mkdtemp(prefix='dillingher-dataset-'))
        shutil.copytree(cache, staging / 'models', dirs_exist_ok=True)
        manifest = {
            'generatedAt': now(),
            'source': PREP_KERNEL,
            'fileCount': len(onnx),
            'models': [
                {'name': Path(f['path']).name, 'size': f['size'], 'sha256': f['sha256']}
                for f in onnx
            ],
        }
        (staging / 'models' / 'dillingher_manifest.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')
        meta = {
            'title': 'Dillingher Model Cache',
            'id': MODEL_DATASET,
            'licenses': [{'name': 'other'}],
        }
        (staging / 'dataset-metadata.json').write_text(json.dumps(meta, indent=2), encoding='utf-8')
        if dataset_exists(MODEL_DATASET):
            proc = kaggle('datasets', 'version', '-p', str(staging), '-m', f'DILLINGHER cache {now()}', check=False, timeout=3600)
        else:
            proc = kaggle('datasets', 'create', '-p', str(staging), check=False, timeout=3600)
        report['publish'] = {
            'ok': proc.returncode == 0,
            'stdout': (proc.stdout or '').strip()[:1200],
            'stderr': (proc.stderr or '').strip()[:1200],
        }
    return report


def op_save_worker(branch: str) -> dict:
    workdir = patch_notebook(WORKER_NOTEBOOK, branch)
    kernel_metadata(workdir, WORKER_KERNEL, WORKER_NOTEBOOK, 'Dillingher Video', gpu=True, sources=[])
    proc = kaggle('kernels', 'push', '-p', str(workdir), '--no-run', check=False, timeout=900)
    return {
        'pushed': proc.returncode == 0,
        'stdout': (proc.stdout or '').strip()[:1500],
        'stderr': (proc.stderr or '').strip()[:1500],
        'stateAfterPush': kernel_status(WORKER_KERNEL),
    }


def op_run_worker(branch: str, force: bool = False) -> dict:
    current = kernel_status(WORKER_KERNEL)
    if current['state'] in RUNNING_STATES and not force:
        return {
            'skipped': True,
            'reason': f'El worker ya esta {current["state"]}; no se duplica la ejecucion.',
            'worker': current,
        }
    sources = [MODEL_DATASET] if dataset_exists(MODEL_DATASET) else []
    if not sources:
        prep = kernel_status(PREP_KERNEL)
        if prep['state'] != 'COMPLETE':
            raise BridgeError(
                'No hay origen de modelos: ni dataset privado ni preparacion COMPLETE. '
                'Ejecutar prepare-models y luego validate-models.'
            )
    workdir = patch_notebook(WORKER_NOTEBOOK, branch)
    kernel_metadata(workdir, WORKER_KERNEL, WORKER_NOTEBOOK, 'Dillingher Video', gpu=True, sources=sources)
    proc = kaggle('kernels', 'push', '-p', str(workdir), '--accelerator', 'NvidiaTeslaT4', check=False, timeout=900)
    return {
        'pushed': proc.returncode == 0,
        'datasetSources': sources,
        'stdout': (proc.stdout or '').strip()[:1500],
        'stderr': (proc.stderr or '').strip()[:1500],
        'stateAfterPush': kernel_status(WORKER_KERNEL),
    }


def op_verify_worker(branch: str) -> dict:
    st = kernel_status(WORKER_KERNEL)
    result = {'status': st, 'files': kernel_files(WORKER_KERNEL), 'evidence': None}
    if st['state'] != 'COMPLETE':
        result['error'] = f'El worker no esta COMPLETE (estado real: {st["state"]}).'
        return result
    outdir = Path(tempfile.mkdtemp(prefix='dillingher-worker-output-'))
    kaggle('kernels', 'output', WORKER_KERNEL, '-p', str(outdir), check=False, timeout=1800)
    files = sorted(p for p in outdir.rglob('*') if p.is_file())
    result['evidence'] = {
        'outputDir': str(outdir),
        'files': [
            {'path': str(p.relative_to(outdir)), 'size': p.stat().st_size} for p in files
        ],
    }
    return result



def op_gpu_acceptance(branch: str, force: bool = False) -> dict:
    """Run the real 11-point acceptance on a Kaggle T4 (no Vercel storage involved)."""
    current = kernel_status(GPU_KERNEL)
    if current['state'] in RUNNING_STATES and not force:
        return {
            'skipped': True,
            'reason': f'La aceptacion GPU ya esta {current["state"]}; no se duplica la ejecucion.',
            'kernel': current,
        }
    workdir = patch_notebook(GPU_NOTEBOOK, branch)
    kernel_metadata(workdir, GPU_KERNEL, GPU_NOTEBOOK, 'Dillingher GPU Aceptacion', gpu=True, sources=[])
    proc = kaggle('kernels', 'push', '-p', str(workdir), '--accelerator', 'NvidiaTeslaT4', check=False, timeout=900)
    return {
        'pushed': proc.returncode == 0,
        'stdout': (proc.stdout or '').strip()[:1500],
        'stderr': (proc.stderr or '').strip()[:1500],
        'stateAfterPush': kernel_status(GPU_KERNEL),
        'note': 'QUEUED significa encolado real en Kaggle. La GPU T4 no se puede reservar por adelantado.',
    }


def op_collect_gpu_evidence(branch: str) -> dict:
    """Collect the GPU acceptance output (report, MP4, ffprobe) into the repository."""
    st = kernel_status(GPU_KERNEL)
    result: dict = {'status': st, 'files': kernel_files(GPU_KERNEL), 'collected': None}
    if st['state'] in RUNNING_STATES:
        result['outcome'] = 'RUNNING'
        result['note'] = 'La aceptacion GPU sigue en cola/ejecucion; reintentar mas tarde.'
        return result
    if st['state'] != 'COMPLETE':
        result['note'] = f'La ultima version no esta COMPLETE (estado real: {st["state"]}).'
        return result

    outdir = Path(tempfile.mkdtemp(prefix='dillingher-gpu-output-'))
    kaggle('kernels', 'output', GPU_KERNEL, '-p', str(outdir), check=False, timeout=2400)

    target = REPO_ROOT / 'reports' / 'gpu-acceptance'
    if target.exists():
        shutil.rmtree(target)
    target.mkdir(parents=True, exist_ok=True)

    report_file = next(outdir.rglob('acceptance-report.json'), None)
    collected = {'report': None, 'video': None, 'skippedLargeVideos': []}
    if report_file is None:
        result['note'] = 'La salida no contiene acceptance-report.json.'
        return result

    data = json.loads(report_file.read_text(encoding='utf-8'))
    shutil.copy2(report_file, target / 'acceptance-report.json')
    collected['allPassed'] = bool(data.get('allPassed'))
    collected['observedStates'] = data.get('observedStates')
    collected['elapsedSec'] = data.get('elapsedSec')
    collected['outputVideo'] = data.get('outputVideo')

    for runtime in outdir.rglob('runtime.txt'):
        shutil.copy2(runtime, target / 'runtime.txt')
        break

    for mp4 in sorted(outdir.rglob('*.mp4')):
        size = mp4.stat().st_size
        if size > 8 * 1024 * 1024:
            collected['skippedLargeVideos'].append({'name': mp4.name, 'size': size})
            continue
        shutil.copy2(mp4, target / mp4.name)
        collected['video'] = {'name': mp4.name, 'size': size}
        break

    collected_files = []
    import hashlib
    for path in sorted(target.iterdir()):
        collected_files.append({
            'file': path.name,
            'size': path.stat().st_size,
            'sha256': hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None,
        })
    collected['files'] = collected_files
    result['collected'] = collected
    result['outcome'] = 'PASS' if collected.get('allPassed') else 'FAIL'
    return result



def _kaggle_token() -> str:
    token = os.environ.get('KAGGLE_API_TOKEN', '').strip()
    if token:
        return token
    path = Path.home() / '.kaggle' / 'access_token'
    return path.read_text(encoding='utf-8').strip() if path.is_file() else ''


def _kaggle_api(path: str) -> dict:
    import urllib.error
    import urllib.request

    token = _kaggle_token()
    if not token:
        raise BridgeError('No hay token de Kaggle disponible para el diagnostico.')
    req = urllib.request.Request(
        f'https://www.kaggle.com/api/v1{path}',
        headers={'Authorization': f'Bearer {token}', 'User-Agent': 'dillingher-bridge/1.0'},
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            raw = resp.read().decode('utf-8')
            return {'statusCode': resp.status, 'body': json.loads(raw) if raw else {}}
    except urllib.error.HTTPError as exc:
        return {'statusCode': exc.code, 'body': exc.read().decode('utf-8')[:600]}
    except Exception as exc:  # noqa: BLE001 - report the real error
        return {'statusCode': -1, 'body': f'{type(exc).__name__}: {exc}'}


def op_diagnose(branch: str) -> dict:
    """Explain the real queue situation: my kernels, their runs and their worker states."""
    listing = _kaggle_api(f'/kernels/list?user={OWNER}&pageSize=50')
    kernels = []
    body = listing.get('body')
    if isinstance(body, list):
        for item in body:
            kernels.append(
                {
                    'ref': item.get('ref'),
                    'title': item.get('title'),
                    'lastRunTime': item.get('lastRunTime'),
                    'totalRunningTime': item.get('totalRunningTime'),
                    'isPrivate': item.get('isPrivate'),
                    'currentVersionId': item.get('currentVersionId'),
                    'categoryIds': item.get('categoryIds'),
                }
            )
    statuses = {}
    for slug in (PREP_KERNEL, WORKER_KERNEL, GPU_KERNEL):
        statuses[slug] = kernel_status(slug)
    queued = [slug for slug, st in statuses.items() if st['state'] in RUNNING_STATES]
    return {
        'kernels': kernels,
        'kernelCount': len(kernels),
        'statuses': statuses,
        'queuedOrRunning': queued,
        'interpretation': (
            'Hay versiones encoladas/en ejecucion: Kaggle no ha asignado maquina todavia. '
            'No se generan versiones nuevas para no duplicar consumo.'
            if queued
            else 'Ninguna version en cola: la ultima ejecucion de cada kernel ya termino.'
        ),
        'apiStatus': listing.get('statusCode'),
        'apiError': listing.get('body') if not isinstance(body, list) else None,
    }


OPERATIONS = {
    'status': op_status,
    'prepare-models': op_prepare_models,
    'validate-models': op_validate_models,
    'save-worker': op_save_worker,
    'run-worker': op_run_worker,
    'verify-worker': op_verify_worker,
    'gpu-acceptance': op_gpu_acceptance,
    'collect-gpu-evidence': op_collect_gpu_evidence,
    'diagnose': op_diagnose,
}


def main(argv: list[str]) -> int:
    operation = argv[1] if len(argv) > 1 else os.environ.get('BRIDGE_OPERATION', 'status')
    branch = os.environ.get('BRIDGE_BRANCH') or os.environ.get('GITHUB_REF_NAME') or 'master'
    force = (os.environ.get('BRIDGE_FORCE', '').lower() in {'1', 'true', 'yes'})

    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    report = {
        'operation': operation,
        'branch': branch,
        'startedAt': now(),
        'commit': os.environ.get('GITHUB_SHA', ''),
        'runUrl': f'{os.environ.get("GITHUB_SERVER_URL", "https://github.com")}/{os.environ.get("GITHUB_REPOSITORY", "")}/actions/runs/{os.environ.get("GITHUB_RUN_ID", "")}',
        'tokenPresent': bool(os.environ.get('KAGGLE_API_TOKEN') or (Path.home() / '.kaggle' / 'access_token').is_file()),
    }

    exit_code = 0
    try:
        handler = OPERATIONS.get(operation)
        if handler is None:
            raise BridgeError(f'Operacion desconocida: {operation}. Opciones: {", ".join(OPERATIONS)}')
        if operation in {'prepare-models', 'run-worker', 'gpu-acceptance'}:
            report['result'] = handler(branch, force=force)
        else:
            report['result'] = handler(branch)
        report['outcome'] = 'PASS'
    except BridgeError as exc:
        report['outcome'] = 'FAIL'
        report['error'] = str(exc)
        exit_code = 1
    except Exception as exc:  # noqa: BLE001 - report every real failure
        report['outcome'] = 'FAIL'
        report['error'] = f'{type(exc).__name__}: {exc}'
        exit_code = 1
    finally:
        report['finishedAt'] = now()

    stamp = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())
    path = REPORT_DIR / f'{operation}-{stamp}.json'
    path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding='utf-8')
    latest = REPORT_DIR / f'latest-{operation}.json'
    latest.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding='utf-8')
    log(f'{operation}: {report["outcome"]} -> {path.relative_to(REPO_ROOT)}')
    if report.get('error'):
        log(f'error: {report["error"]}')
    return exit_code


if __name__ == '__main__':
    sys.exit(main(sys.argv))

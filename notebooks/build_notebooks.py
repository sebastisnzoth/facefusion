#!/usr/bin/env python3
"""Generate the two DILLINGHER Kaggle notebooks from a single source of truth.

Keeping the notebooks generated avoids drift between:
  * the branch they clone,
  * the model list they must verify,
  * the evidence they must emit for the bridge to collect.

Run:  python notebooks/build_notebooks.py
"""

from __future__ import annotations

import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
BRANCH = 'arena/5f92beec-facefusion'

REQUIRED_MODELS = [
	'ghost_2_256.onnx',
	'edtalk_256.onnx',
	'uvr_mdxnet.onnx',
	'yunet.onnx',
	'2dfan4.onnx',
	'bisenet_resnet_34.onnx',
	'nsfw_1.onnx',
	'nsfw_2.onnx',
]

PREP_SETUP = f'''import json, os, subprocess, sys, time
from pathlib import Path

branch = '{BRANCH}'
base = Path('/kaggle/working')
repo = base / 'facefusion'
deps = base / 'dillingher_deps'


def run(args, **kw):
    print('etapa:', str(args[0]), flush=True)
    return subprocess.run(args, check=True, **kw)


if not repo.exists():
    run(['git', 'clone', '--depth', '1', '-b', branch, 'https://github.com/sebastisnzoth/facefusion.git', str(repo)])
else:
    run(['git', 'pull', '--ff-only', 'origin', branch], cwd=repo)
head = subprocess.run(['git', 'log', '-1', '--oneline'], cwd=repo, capture_output=True, text=True).stdout.strip()
print('commit:', head, flush=True)
assert 'facefusion' in str(repo)

requirements = [x.strip() for x in (repo / 'requirements.txt').read_text().splitlines()
                if x.strip() and not x.strip().startswith('#') and not x.strip().lower().startswith('onnxruntime')]
deps.mkdir(exist_ok=True)
env = os.environ.copy()
env['PYTHONPATH'] = str(deps)
env['OMP_NUM_THREADS'] = '1'
env['OPENBLAS_NUM_THREADS'] = '1'
# Isolated install: never mutates Kaggle's global packages.
if not (deps / '.ready').exists():
    run([sys.executable, '-m', 'pip', 'install', '--target', str(deps), '--no-cache-dir',
         '--quiet', *requirements, 'onnxruntime-gpu==1.24.4'])
    (deps / '.ready').touch()
env['LD_LIBRARY_PATH'] = ':'.join(
    [str(p) for folder in __import__('site').getsitepackages() for p in Path(folder).glob('nvidia/*/lib')]
    + [str(p) for p in deps.glob('nvidia/*/lib')]
    + [env.get('LD_LIBRARY_PATH', '')]
)
run([sys.executable, '-c', 'import cv2, scipy, onnxruntime; print("DEPENDENCIAS OK")'], env=env, cwd=repo)
'''

PREP_MODELS = f'''import hashlib, json, shutil
from pathlib import Path

required = {REQUIRED_MODELS!r}
models_dir = repo / '.assets' / 'models'
print('Descargando modelos oficiales (hash verificado por FaceFusion)...', flush=True)
run([sys.executable, '-u', 'facefusion.py', 'force-download',
     '--download-scope', 'lite', '--download-providers', 'github', 'huggingface',
     '--log-level', 'info'], env=env, cwd=repo)

present = {{p.name: p.stat().st_size for p in models_dir.glob('*.onnx')}} if models_dir.is_dir() else {{}}
missing = [name for name in required if name not in present]
print('modelos presentes:', len(present), flush=True)
for name in required:
    print(f'  {{"OK " if name in present else "FALTA"}} {{name}} {{present.get(name, 0)}} bytes', flush=True)
if missing:
    # FaceFusion also downloads on demand at processing time; the worker keeps internet
    # enabled, so a partial cache degrades performance, never correctness.
    print('AVISO: modelos faltantes que el worker descargará al procesar:', missing, flush=True)

out = base / 'dillingher_model_cache'
out.mkdir(parents=True, exist_ok=True)
shutil.copytree(models_dir, out, dirs_exist_ok=True)

manifest = {{'generatedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'commit': head,
            'branch': branch, 'required': required, 'missing': missing, 'models': []}}
for path in sorted(out.glob('*.onnx')):
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        for block in iter(lambda: handle.read(4 * 1024 * 1024), b''):
            digest.update(block)
    manifest['models'].append({{'name': path.name, 'size': path.stat().st_size, 'sha256': digest.hexdigest()}})
(out / 'dillingher_manifest.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')

total = sum(m['size'] for m in manifest['models'])
assert manifest['models'], 'No se descargó ningún modelo ONNX: la preparación NO está completa.'
assert not missing, 'Cache incompleto: faltan modelos requeridos, revisar la salida antes de usarla como dataset.'
print(f'MODELOS PREPARADOS: {{len(manifest["models"])}} archivos, {{total / (1024**3):.2f}} GB -> {{out}}', flush=True)
run(['du', '-sh', str(out)])
'''

WORKER_SETUP = f'''import os, subprocess, sys, time
from pathlib import Path

branch = '{BRANCH}'
base = Path('/kaggle/working')
repo = base / 'facefusion'
deps = base / 'dillingher_deps'
evidence = base / 'dillingher_evidence'
evidence.mkdir(parents=True, exist_ok=True)


def run(args, **kw):
    print('etapa:', str(args[0]), flush=True)
    return subprocess.run(args, check=True, **kw)


if not repo.exists():
    run(['git', 'clone', '--depth', '1', '-b', branch, 'https://github.com/sebastisnzoth/facefusion.git', str(repo)])
else:
    run(['git', 'pull', '--ff-only', 'origin', branch], cwd=repo)
head = subprocess.run(['git', 'log', '-1', '--oneline'], cwd=repo, capture_output=True, text=True).stdout.strip()
print('commit:', head, flush=True)

gpu = subprocess.run(['nvidia-smi'], capture_output=True, text=True)
print(gpu.stdout or gpu.stderr, flush=True)
if gpu.returncode != 0:
    raise RuntimeError('GPU no disponible: activar acelerador T4 en Kaggle antes de continuar')

requirements = [x.strip() for x in (repo / 'requirements.txt').read_text().splitlines()
                if x.strip() and not x.strip().startswith('#') and not x.strip().lower().startswith('onnxruntime')]
deps.mkdir(exist_ok=True)
env = os.environ.copy()
env['PYTHONPATH'] = str(deps)
env['OMP_NUM_THREADS'] = '1'
env['OPENBLAS_NUM_THREADS'] = '1'
if not (deps / '.ready').exists():
    run([sys.executable, '-m', 'pip', 'install', '--target', str(deps), '--no-cache-dir',
         '--quiet', *requirements, 'onnxruntime-gpu==1.24.4'])
    (deps / '.ready').touch()
env['LD_LIBRARY_PATH'] = ':'.join(
    [str(p) for folder in __import__('site').getsitepackages() for p in Path(folder).glob('nvidia/*/lib')]
    + [str(p) for p in deps.glob('nvidia/*/lib')]
    + [env.get('LD_LIBRARY_PATH', '')]
)
env['STUDIO_EXECUTION_PROVIDER'] = 'cuda'
env['STUDIO_WORKER_PROVIDER'] = 'kaggle'
env['STUDIO_EVIDENCE_DIR'] = str(evidence)
run([sys.executable, '-c', 'import cv2, scipy, onnxruntime; print("DEPENDENCIAS OK")'], env=env, cwd=repo)
'''

WORKER_CUDA = '''cuda_test = """
import numpy as np
import onnxruntime as ort
from onnx import TensorProto, helper

ort.preload_dlls(directory=None)
x = helper.make_tensor_value_info('x', TensorProto.FLOAT, [2])
y = helper.make_tensor_value_info('y', TensorProto.FLOAT, [2])
graph = helper.make_graph([helper.make_node('Add', ['x', 'x'], ['y'])], 'cuda_probe', [x], [y])
model = helper.make_model(graph, opset_imports=[helper.make_opsetid('', 13)], ir_version=8)
session = ort.InferenceSession(model.SerializeToString(), providers=['CUDAExecutionProvider'])
assert session.get_providers()[0] == 'CUDAExecutionProvider', session.get_providers()
result = session.run(None, {'x': np.array([2, 3], dtype=np.float32)})[0]
np.testing.assert_array_equal(result, np.array([4, 6], dtype=np.float32))
print('CUDA OK: inferencia real ejecutada en GPU')
"""
# A real inference must succeed before any job is claimed: provider availability is not proof.
run([sys.executable, '-u', '-c', cuda_test], env=env, cwd=repo)
cuda_ok = True
'''

WORKER_MODELS = '''import hashlib, json, shutil
from pathlib import Path

assert globals().get('cuda_ok', False), 'Ejecutar primero la prueba CUDA real'
required = %(required)r
models_dir = repo / '.assets' / 'models'
models_dir.mkdir(parents=True, exist_ok=True)

candidates = []
# Priority 1: private Kaggle dataset produced by validate-models (kernel metadata dataset_sources).
for path in Path('/kaggle/input').rglob('dillingher_manifest.json'):
    candidates.append(path.parent)
# Priority 2: previous preparation kernel version mounted as an input.
for path in Path('/kaggle/input').rglob('dillingher_model_cache'):
    if path.is_dir():
        candidates.append(path)

restored_from = None
manifest = {}
for source in candidates:
    manifest_file = source / 'dillingher_manifest.json'
    if manifest_file.is_file():
        try:
            manifest = json.loads(manifest_file.read_text(encoding='utf-8'))
        except Exception:
            manifest = {}
    shutil.copytree(source, models_dir, dirs_exist_ok=True)
    restored_from = str(source)
    break

if restored_from:
    print('Cache restaurada desde:', restored_from, flush=True)
else:
    print('Sin cache montado: descargando modelos oficiales con verificación de hash de FaceFusion', flush=True)
    run([sys.executable, '-u', 'facefusion.py', 'force-download', '--download-scope', 'lite',
         '--download-providers', 'github', 'huggingface', '--log-level', 'info'], env=env, cwd=repo)

# Integrity: every file listed in the manifest must exist with the same SHA-256.
mismatches = []
for entry in manifest.get('models', []):
    target = models_dir / entry['name']
    if not target.is_file():
        mismatches.append(f"falta {entry['name']}")
        continue
    digest = hashlib.sha256()
    with target.open('rb') as handle:
        for block in iter(lambda: handle.read(4 * 1024 * 1024), b''):
            digest.update(block)
    if digest.hexdigest() != entry['sha256']:
        mismatches.append(f"hash distinto en {entry['name']}")
if mismatches:
    raise RuntimeError('Cache de modelos corrupto: ' + '; '.join(mismatches[:5]))

present = {p.name: p.stat().st_size for p in models_dir.glob('*.onnx')}
missing = [name for name in required if name not in present]
print(f'Modelos disponibles: {len(present)}; faltantes que se descargarán al procesar: {missing}', flush=True)
(repo / '.assets' / 'models').mkdir(parents=True, exist_ok=True)
print('Integridad del cache verificada', flush=True)
'''

WORKER_RUN = '''from kaggle_secrets import UserSecretsClient

worker_env = env.copy()
worker_env['STUDIO_API_URL'] = 'https://dillingher-video-studio.vercel.app'
worker_env['STUDIO_WORKER_TOKEN'] = UserSecretsClient().get_secret('STUDIO_WORKER_TOKEN').strip()
assert worker_env['STUDIO_WORKER_TOKEN'], 'Falta el secreto STUDIO_WORKER_TOKEN en Kaggle (Add-ons > Secrets)'
worker_env['STUDIO_EVIDENCE_DIR'] = str(evidence)

# --once processes at most one real job, and now WAITS for it instead of exiting on an
# empty queue, so it can be launched before the job exists.
run([sys.executable, '-u', '-c',
     'import onnxruntime as ort; ort.preload_dlls(directory=None); '
     'from worker.pull_worker import main; raise SystemExit(main())',
     '--once', '--poll-seconds', '5', '--heartbeat-seconds', '25',
     '--wait-for-job-seconds', '1500'], env=worker_env, cwd=repo)
''' % {}

WORKER_EVIDENCE = '''import json
from pathlib import Path

summary = evidence / 'worker-evidence.json'
if summary.is_file():
    records = json.loads(summary.read_text(encoding='utf-8'))
    print(f'Registros de evidencia: {len(records)}', flush=True)
    for record in records:
        print(json.dumps({k: record.get(k) for k in ('jobId', 'outcome', 'sizeBytes', 'durationSec',
                                                     'videoCodec', 'audioCodec', 'sha256', 'executionProvider')},
                         ensure_ascii=False), flush=True)
else:
    print('Sin evidencia: el worker no procesó ningún trabajo en esta sesión.', flush=True)
print('Directorio de evidencia:', evidence, flush=True)
'''


def notebook(cells: list) -> dict:
	"""Wrap (type, source) tuples into a minimal valid nbformat 4 notebook."""
	converted = []
	for kind, source in cells:
		if kind == 'md':
			converted.append({'cell_type': 'markdown', 'metadata': {}, 'source': source.splitlines(keepends=True)})
		else:
			converted.append({
				'cell_type': 'code',
				'metadata': {},
				'outputs': [],
				'execution_count': None,
				'source': source.splitlines(keepends=True),
			})
	return {
		'cells': converted,
		'metadata': {
			'kernelspec': {'display_name': 'Python 3', 'language': 'python', 'name': 'python3'},
			'language_info': {'name': 'python', 'version': '3.11'},
		},
		'nbformat': 4,
		'nbformat_minor': 5,
	}



GPU_SETUP = f'''import os, subprocess, sys, time
from pathlib import Path

branch = '{BRANCH}'
base = Path('/kaggle/working')
repo = base / 'facefusion'
deps = base / 'dillingher_deps'
out_dir = base / 'dillingher_engine_evidence'
out_dir.mkdir(parents=True, exist_ok=True)


def run(args, **kw):
    print('etapa:', str(args[0]), flush=True)
    return subprocess.run(args, check=True, **kw)


gpu = subprocess.run(['nvidia-smi'], capture_output=True, text=True)
print(gpu.stdout or gpu.stderr, flush=True)
if gpu.returncode != 0:
    raise RuntimeError('GPU no disponible: activar acelerador T4 en Kaggle antes de continuar')

if not repo.exists():
    run(['git', 'clone', '--depth', '1', '-b', branch, 'https://github.com/sebastisnzoth/facefusion.git', str(repo)])
else:
    run(['git', 'pull', '--ff-only', 'origin', branch], cwd=repo)
head = subprocess.run(['git', 'log', '-1', '--oneline'], cwd=repo, capture_output=True, text=True).stdout.strip()
print('commit:', head, flush=True)

requirements = [x.strip() for x in (repo / 'requirements.txt').read_text().splitlines()
                if x.strip() and not x.strip().startswith('#') and not x.strip().lower().startswith('onnxruntime')]
deps.mkdir(exist_ok=True)
env = os.environ.copy()
env['PYTHONPATH'] = str(deps)
env['OMP_NUM_THREADS'] = '1'
env['OPENBLAS_NUM_THREADS'] = '1'
if not (deps / '.ready').exists():
    run([sys.executable, '-m', 'pip', 'install', '--target', str(deps), '--no-cache-dir',
         '--quiet', *requirements, 'onnxruntime-gpu==1.24.4'])
    (deps / '.ready').touch()
env['LD_LIBRARY_PATH'] = ':'.join(
    [str(p) for folder in __import__('site').getsitepackages() for p in Path(folder).glob('nvidia/*/lib')]
    + [str(p) for p in deps.glob('nvidia/*/lib')]
    + [env.get('LD_LIBRARY_PATH', '')]
)
env['STUDIO_EXECUTION_PROVIDER'] = 'cuda'
run([sys.executable, '-c', 'import cv2, scipy, onnxruntime; print("DEPENDENCIAS OK")'], env=env, cwd=repo)
'''

GPU_ACC = '''import json, subprocess, sys
from pathlib import Path

report_path = out_dir / 'acceptance-report.json'
if report_path.exists():
    report_path.unlink()

# Real 11-point acceptance on the actual T4 GPU: FaceFusion runs with
# --execution-providers cuda, exports a real H.264/AAC MP4 and downloads it
# through the authenticated worker API. No Vercel storage is involved.
run([sys.executable, '-u', 'worker/acceptance_test.py',
     '--out-dir', str(out_dir), '--clip-seconds', '3', '--resolution', '480p',
     '--aspect-ratio', '16:9', '--timeout-seconds', '3000'], env=env, cwd=repo)

data = json.loads(report_path.read_text(encoding='utf-8'))
print('allPassed:', data['allPassed'], flush=True)
print('estados:', ' -> '.join(data.get('observedStates') or []), flush=True)
print('output:', json.dumps(data.get('outputVideo')), flush=True)
print('elapsedSec:', data.get('elapsedSec'), flush=True)
(out_dir / 'runtime.txt').write_text(
    'gpu: ' + subprocess.run(['nvidia-smi', '--query-gpu=name', '--format=csv,noheader'],
                             capture_output=True, text=True).stdout.strip() + chr(10) +
    'onnxruntime: ' + subprocess.run([sys.executable, '-c',
        'import onnxruntime as o; print(o.__version__, o.get_available_providers())'],
        capture_output=True, text=True, env=env).stdout.strip() + chr(10),
    encoding='utf-8')
assert data['allPassed'], 'La aceptación en GPU no pasó todos los puntos'
print('EVIDENCIA GPU LISTA:', out_dir, flush=True)
'''

GPU_NOTEBOOK = notebook([
	('md', """# DILLINGHER — Aceptación real en GPU (Kaggle T4)

Prueba el **motor completo en GPU**: detección facial, reemplazo facial (`ghost_2_256`),
sincronización labial (`edtalk_256` + `uvr_mdxnet`), exportación FFmpeg H.264/AAC, descarga
autenticada y limpieza de temporales — ejecutando `worker/acceptance_test.py` con
`STUDIO_EXECUTION_PROVIDER=cuda`.

No interviene Vercel Blob: el servidor de worker se levanta dentro de la sesión de Kaggle.
Usa únicamente assets públicos oficiales de FaceFusion (sin datos personales)."""),
	('code', GPU_SETUP),
	('code', GPU_ACC),
])


PREP_NOTEBOOK = notebook([
	('md', """# DILLINGHER — Preparar modelos (CPU)

Ejecuta en Kaggle con **Internet activado** y **GPU desactivada** (la descarga no necesita GPU).
`Save & Run All` publica esta versión; su salida (`dillingher_model_cache`) se convierte en un
dataset privado mediante el puente de GitHub Actions (`validate-models`).

No usa secretos, no procesa vídeos y no modifica paquetes globales de Kaggle: las dependencias se
instalan aisladas en `/kaggle/working/dillingher_deps`.

Si la ejecución falla, **no** asumir que los modelos quedaron guardados: la celda de manifiesto
valida cada archivo y aborta si falta alguno."""),
	('code', PREP_SETUP),
	('code', PREP_MODELS),
])

WORKER_NOTEBOOK = notebook([
	('md', """# DILLINGHER — Worker GPU (Kaggle T4)

Requisitos: acelerador **GPU T4**, **Internet activado** y el secreto `STUDIO_WORKER_TOKEN`
(Add-ons → Secrets). Procesar **solo** material para el cual exista autorización expresa.

El notebook:
1. clona la rama `arena/5f92beec-facefusion`,
2. instala dependencias aisladas,
3. valida CUDA con una **inferencia real** (no solo la disponibilidad del provider),
4. restaura los modelos desde el dataset privado verificando SHA-256 (o los descarga si no hay cache),
5. espera un trabajo real en la cola y lo procesa (`--once`),
6. deja evidencia verificable en `/kaggle/working/dillingher_evidence`."""),
	('code', WORKER_SETUP),
	('code', WORKER_CUDA),
	('code', WORKER_MODELS % {'required': REQUIRED_MODELS}),
	('md', """## Procesar un trabajo

Se ejecuta **una vez** por trabajo. Si la cola está vacía, espera hasta 25 minutos a que aparezca
un trabajo real (no inventa latidos ni estados). Repetir esta celda para el siguiente trabajo."""),
	('code', WORKER_RUN),
	('code', WORKER_EVIDENCE),
])


def main() -> None:
	(HERE / 'Dillingher_Preparar_Modelos.ipynb').write_text(
		json.dumps(PREP_NOTEBOOK, indent=1, ensure_ascii=False), encoding='utf-8')
	(HERE / 'Dillingher_Kaggle_Worker.ipynb').write_text(
		json.dumps(WORKER_NOTEBOOK, indent=1, ensure_ascii=False), encoding='utf-8')
	(HERE / 'Dillingher_Kaggle_GPU_Acceptance.ipynb').write_text(
		json.dumps(GPU_NOTEBOOK, indent=1, ensure_ascii=False), encoding='utf-8')

	# Fail closed: every generated code cell must compile.
	for name in ('Dillingher_Preparar_Modelos.ipynb', 'Dillingher_Kaggle_Worker.ipynb',
	             'Dillingher_Kaggle_GPU_Acceptance.ipynb'):
		data = json.loads((HERE / name).read_text(encoding='utf-8'))
		for index, cell in enumerate(data['cells']):
			if cell['cell_type'] == 'code':
				compile(''.join(cell['source']), f'{name}[{index}]', 'exec')
		print('ok', name, len(data['cells']), 'cells')


if __name__ == '__main__':
	main()

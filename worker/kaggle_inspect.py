#!/usr/bin/env python3
"""Read-only Kaggle & Vercel Preview diagnostics helper for DILLINGHER AI Video Studio.

Strictly READ-ONLY:
  - Never pushes, forks, queues, cancels, or mutates any Kaggle kernel or dataset.
  - Never modifies any Vercel deployment or environment variable.
  - Redacts all known secret patterns and runtime token values before saving/printing.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional

OWNER = 'sebastianzoth'
TRACKED_KERNELS = (
    f'{OWNER}/dillingher-video',
    f'{OWNER}/dillingher-preparar-modelos',
    f'{OWNER}/dillingher-gpu-aceptacion',
)
MODEL_DATASET = f'{OWNER}/dillingher-model-cache'

SECRET_ENV_NAMES = (
    'KAGGLE_API_TOKEN',
    'KAGGLE_KEY',
    'VERCEL_AUTOMATION_BYPASS_SECRET',
    'STUDIO_DIAG_TOKEN',
    'STUDIO_WORKER_TOKEN',
    'VERCEL_TOKEN',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY',
    'UPSTASH_REDIS_REST_URL',
    'UPSTASH_REDIS_REST_TOKEN',
    'BLOB_READ_WRITE_TOKEN',
    'CRON_SECRET',
)

REDACT_PATTERNS = [
    (re.compile(r'(?i)(authorization\s*[:=]\s*bearer\s+)[^\s"\'&,}]+'), r'\1[REDACTED]'),
    (re.compile(r'(?i)(bearer\s+)[A-Za-z0-9._~+/=-]{12,}'), r'\1[REDACTED]'),
    (re.compile(r'(?i)(x-vercel-protection-bypass\s*[:=]\s*)[^\s"\'&,}]+'), r'\1[REDACTED]'),
    (re.compile(r'(?i)(x-studio-diag-token\s*[:=]\s*)[^\s"\'&,}]+'), r'\1[REDACTED]'),
    (re.compile(r'(?i)([?&](?:token|bypass|key|secret|X-Amz-Signature|X-Amz-Credential)=)[^&\s"\']+'), r'\1[REDACTED]'),
    (re.compile(r'\bKGAT_[A-Za-z0-9._-]{10,}\b'), '[REDACTED_KAGGLE_TOKEN]'),
    (re.compile(r'\bvercel_blob_rw_[A-Za-z0-9._-]{10,}\b'), '[REDACTED_BLOB_TOKEN]'),
    (re.compile(r'\bK00[0-9][A-Za-z0-9+/=_-]{20,}\b'), '[REDACTED_B2_SECRET]'),
    (re.compile(r'\b00[0-9][0-9a-f]{22}\b'), '[REDACTED_B2_KEYID]'),
    (re.compile(r'\bgh[pousr]_[A-Za-z0-9]{20,}\b'), '[REDACTED_GH_TOKEN]'),
]


def _collect_runtime_secrets() -> List[str]:
    vals: List[str] = []
    for name in SECRET_ENV_NAMES + ('GITHUB_TOKEN', 'ACTIONS_RUNTIME_TOKEN'):
        raw = (os.environ.get(name) or '').strip()
        if len(raw) >= 8:
            vals.append(raw)
    vals.sort(key=len, reverse=True)
    return vals


def redact(text: str, runtime_secrets: Optional[List[str]] = None) -> str:
    if not text:
        return text
    out = text
    for sec in runtime_secrets or []:
        if sec in out:
            out = out.replace(sec, '[REDACTED_ENV]')
    for pattern, repl in REDACT_PATTERNS:
        out = pattern.sub(repl, out)
    return out


def redact_obj(obj: Any, runtime_secrets: List[str]) -> Any:
    if isinstance(obj, str):
        return redact(obj, runtime_secrets)
    if isinstance(obj, list):
        return [redact_obj(x, runtime_secrets) for x in obj]
    if isinstance(obj, dict):
        return {str(k): redact_obj(v, runtime_secrets) for k, v in obj.items()}
    return obj


def _iso_now() -> str:
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def _kaggle_token() -> str:
    token = (os.environ.get('KAGGLE_API_TOKEN') or '').strip()
    if token:
        return token
    p = Path.home() / '.kaggle' / 'access_token'
    return p.read_text(encoding='utf-8').strip() if p.is_file() else ''


def _setup_kaggle_access_token(token: str) -> None:
    if not token:
        return
    cfg = Path.home() / '.kaggle'
    cfg.mkdir(parents=True, exist_ok=True)
    os.chmod(cfg, 0o700)
    tok_file = cfg / 'access_token'
    tok_file.write_text(token + '\n', encoding='utf-8')
    os.chmod(tok_file, 0o600)


def kaggle_get(path: str, token: str, runtime_secrets: List[str], timeout: int = 60) -> Dict[str, Any]:
    url = f'https://www.kaggle.com/api/v1{path}'
    req = urllib.request.Request(
        url,
        method='GET',
        headers={
            'Authorization': f'Bearer {token}',
            'Accept': 'application/json',
            'User-Agent': 'dillingher-readonly-inspect/1.0',
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode('utf-8', errors='replace')
            try:
                parsed: Any = json.loads(raw) if raw.strip() else {}
            except json.JSONDecodeError:
                parsed = raw[:8000]
            return {'statusCode': resp.status, 'ok': True, 'body': redact_obj(parsed, runtime_secrets)}
    except urllib.error.HTTPError as exc:
        err_raw = exc.read().decode('utf-8', errors='replace')[:2000]
        return {'statusCode': exc.code, 'ok': False, 'error': redact(err_raw, runtime_secrets)}
    except Exception as exc:  # noqa: BLE001
        return {'statusCode': -1, 'ok': False, 'error': redact(f'{type(exc).__name__}: {exc}', runtime_secrets)}


def kaggle_cli_readonly(args: List[str], runtime_secrets: List[str], timeout: int = 120) -> Dict[str, Any]:
    allowed_subcommands = {
        ('kernels', 'status'),
        ('kernels', 'output'),
        ('kernels', 'files'),
        ('kernels', 'pull'),
        ('kernels', 'list'),
        ('datasets', 'files'),
        ('datasets', 'status'),
    }
    if len(args) < 2 or (args[0], args[1]) not in allowed_subcommands:
        raise ValueError(f'Refusing non-readonly kaggle subcommand: {args[:2]}')
    try:
        proc = subprocess.run(
            ['kaggle', *args],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return {
            'exitCode': proc.returncode,
            'stdout': redact((proc.stdout or '').strip()[:6000], runtime_secrets),
            'stderr': redact((proc.stderr or '').strip()[:3000], runtime_secrets),
        }
    except FileNotFoundError:
        return {'exitCode': -1, 'stdout': '', 'stderr': 'kaggle CLI not installed'}
    except subprocess.TimeoutExpired:
        return {'exitCode': -2, 'stdout': '', 'stderr': f'timeout after {timeout}s'}


def parse_kaggle_log_field(raw_log: Any, runtime_secrets: List[str]) -> str:
    """Convert Kaggle JSON-lines/array log payload into readable lines."""
    if not raw_log:
        return ''
    if isinstance(raw_log, str):
        stripped = raw_log.strip()
        if stripped.startswith('['):
            try:
                entries = json.loads(stripped)
                if isinstance(entries, list):
                    lines: List[str] = []
                    for entry in entries:
                        if isinstance(entry, dict):
                            t = entry.get('time', '')
                            stream = entry.get('stream_name', '')
                            data = entry.get('data', '')
                            t_str = f'{t:.2f}s' if isinstance(t, (int, float)) else str(t)
                            lines.append(f'[{t_str} {stream}] {data}'.rstrip('\n'))
                        else:
                            lines.append(str(entry))
                    return redact('\n'.join(lines), runtime_secrets)
            except json.JSONDecodeError:
                pass
        return redact(stripped, runtime_secrets)
    return redact(json.dumps(raw_log, ensure_ascii=False, indent=2), runtime_secrets)


def inspect_preview(preview_url: str, runtime_secrets: List[str]) -> Dict[str, Any]:
    """Read-only probe of Vercel Preview /api/health and (if token present) /api/diagnostics."""
    base = preview_url.strip().rstrip('/')
    if not base:
        return {'skipped': True}

    bypass = (os.environ.get('VERCEL_AUTOMATION_BYPASS_SECRET') or '').strip()
    diag_token = (os.environ.get('STUDIO_DIAG_TOKEN') or '').strip()

    def _get(path: str, extra_headers: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
        headers = {
            'Accept': 'application/json',
            'User-Agent': 'dillingher-readonly-inspect/1.0',
        }
        if bypass:
            headers['x-vercel-protection-bypass'] = bypass
        if extra_headers:
            headers.update(extra_headers)
        req = urllib.request.Request(f'{base}{path}', method='GET', headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                ct = resp.headers.get('content-type', '')
                body = resp.read().decode('utf-8', errors='replace')
                parsed: Any
                if 'application/json' in ct or body.lstrip().startswith('{'):
                    try:
                        parsed = json.loads(body)
                    except json.JSONDecodeError:
                        parsed = body[:2000]
                else:
                    parsed = {
                        'htmlSnippet': body[:400],
                        'isVercelSso': ('Vercel' in body and ('Authentication' in body or 'Protected Deployment' in body)),
                    }
                return {
                    'httpStatus': resp.status,
                    'contentType': ct,
                    'body': redact_obj(parsed, runtime_secrets),
                }
        except urllib.error.HTTPError as exc:
            ct = exc.headers.get('content-type', '') if exc.headers else ''
            body = exc.read().decode('utf-8', errors='replace')
            is_sso = 'Vercel' in body and ('Authentication' in body or 'sso' in body.lower() or 'Protected Deployment' in body)
            parsed_err: Any
            if 'application/json' in ct or body.lstrip().startswith('{'):
                try:
                    parsed_err = json.loads(body)
                except json.JSONDecodeError:
                    parsed_err = body[:1000]
            else:
                parsed_err = {'snippet': body[:400], 'isVercelSso': is_sso}
            return {
                'httpStatus': exc.code,
                'contentType': ct,
                'isVercelSso': is_sso,
                'body': redact_obj(parsed_err, runtime_secrets),
            }
        except Exception as exc:  # noqa: BLE001
            return {'httpStatus': -1, 'error': redact(f'{type(exc).__name__}: {exc}', runtime_secrets)}

    result: Dict[str, Any] = {
        'baseUrl': base,
        'bypassHeaderSent': bool(bypass),
        'diagTokenHeaderSent': bool(diag_token),
        'health': _get('/api/health'),
    }
    if diag_token:
        # Send token only in header so it never appears in query logs
        result['diagnostics'] = _get('/api/diagnostics', {'x-studio-diag-token': diag_token})
    else:
        result['diagnostics'] = {'skipped': True, 'reason': 'STUDIO_DIAG_TOKEN not present in runner env'}
    return result


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description='DILLINGHER read-only Kaggle & Preview inspector')
    parser.add_argument('--out-dir', default='/tmp/dillingher-kaggle-inspect', help='Output directory for sanitized reports')
    parser.add_argument('--preview-url', default='', help='Optional Vercel preview URL for read-only /api/health probe')
    args = parser.parse_args(argv)

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    logs_dir = out_dir / 'logs'
    logs_dir.mkdir(parents=True, exist_ok=True)
    sources_dir = out_dir / 'sources'
    sources_dir.mkdir(parents=True, exist_ok=True)

    runtime_secrets = _collect_runtime_secrets()
    secret_presence = {name: bool((os.environ.get(name) or '').strip()) for name in SECRET_ENV_NAMES}

    token = _kaggle_token()
    _setup_kaggle_access_token(token)

    report: Dict[str, Any] = {
        'generatedAt': _iso_now(),
        'readonly': True,
        'secretPresence': secret_presence,
        'kaggle': {
            'tokenPresent': bool(token),
            'kernelsList': None,
            'trackedStatuses': {},
            'allKernelStatuses': {},
            'modelDataset': None,
            'myDatasets': None,
            'errorDiagnostics': {},
            'completedArtifacts': {},
        },
        'preview': None,
    }

    if token:
        listing = kaggle_get(f'/kernels/list?user={urllib.parse.quote(OWNER)}&pageSize=50', token, runtime_secrets)
        mine_listing = kaggle_get('/kernels/list?mine=true&pageSize=50', token, runtime_secrets)
        report['kaggle']['kernelsList'] = {
            'userQueryStatus': listing['statusCode'],
            'mineQueryStatus': mine_listing['statusCode'],
            'kernels': [],
        }

        discovered_slugs: List[str] = list(TRACKED_KERNELS)
        seen = set(discovered_slugs)
        merged: Dict[str, Dict[str, Any]] = {}
        for source_resp in (listing, mine_listing):
            body = source_resp.get('body')
            if isinstance(body, list):
                for item in body:
                    if not isinstance(item, dict):
                        continue
                    ref = str(item.get('ref') or '').strip()
                    if not ref:
                        continue
                    merged[ref] = {
                        'ref': ref,
                        'title': item.get('title'),
                        'lastRunTime': item.get('lastRunTime'),
                        'totalRunningTime': item.get('totalRunningTime'),
                        'isPrivate': item.get('isPrivate'),
                        'currentVersionId': item.get('currentVersionId'),
                        'kernelType': item.get('kernelType'),
                        'language': item.get('language'),
                        'enableGpu': item.get('enableGpu'),
                    }
                    if ref not in seen:
                        seen.add(ref)
                        discovered_slugs.append(ref)
        report['kaggle']['kernelsList']['kernels'] = list(merged.values())

        for slug in discovered_slugs:
            if '/' not in slug:
                continue
            owner, kslug = slug.split('/', 1)
            st_api = kaggle_get(
                f'/kernels/status?userName={urllib.parse.quote(owner)}&kernelSlug={urllib.parse.quote(kslug)}',
                token,
                runtime_secrets,
            )
            st_cli = kaggle_cli_readonly(['kernels', 'status', slug], runtime_secrets, timeout=60) if slug in TRACKED_KERNELS else None
            entry = {
                'slug': slug,
                'apiStatus': st_api,
                'cliStatus': st_cli,
            }
            report['kaggle']['allKernelStatuses'][slug] = entry
            if slug in TRACKED_KERNELS:
                report['kaggle']['trackedStatuses'][slug] = entry

            # Extract state string
            body = st_api.get('body') if isinstance(st_api.get('body'), dict) else {}
            state_str = str(body.get('status') or '').upper()
            failure_msg = str(body.get('failureMessage') or '').strip()

            should_inspect_details = (
                slug == f'{OWNER}/dillingher-video'
                or (slug in TRACKED_KERNELS and ('ERROR' in state_str or 'COMPLETE' in state_str or 'FAIL' in state_str or 'CANCEL' in state_str))
            )
            if should_inspect_details:
                safe_name = slug.replace('/', '__')
                out_api = kaggle_get(
                    f'/kernels/output?userName={urllib.parse.quote(owner)}&kernelSlug={urllib.parse.quote(kslug)}',
                    token,
                    runtime_secrets,
                    timeout=120,
                )
                out_body = out_api.get('body') if isinstance(out_api.get('body'), dict) else {}
                log_text = parse_kaggle_log_field(out_body.get('log'), runtime_secrets)
                files_list = out_body.get('files') if isinstance(out_body.get('files'), list) else []

                if log_text:
                    (logs_dir / f'{safe_name}.api.log').write_text(log_text, encoding='utf-8')

                # Also invoke read-only `kaggle kernels output` to capture .log / report files
                cli_out_files: List[Dict[str, Any]] = []
                with tempfile.TemporaryDirectory(prefix=f'kout-{safe_name}-') as tmp:
                    tmp_path = Path(tmp)
                    cli_out = kaggle_cli_readonly(['kernels', 'output', slug, '-p', str(tmp_path)], runtime_secrets, timeout=180)
                    for fp in sorted(tmp_path.rglob('*')):
                        if not fp.is_file():
                            continue
                        rel = str(fp.relative_to(tmp_path))
                        sz = fp.stat().st_size
                        cli_out_files.append({'path': rel, 'size': sz})
                        if fp.suffix.lower() in {'.log', '.txt', '.json'} and sz <= 512 * 1024:
                            txt = redact(fp.read_text(encoding='utf-8', errors='replace'), runtime_secrets)
                            (logs_dir / f'{safe_name}__{rel.replace("/", "_")}').write_text(txt, encoding='utf-8')

                # Pull exact metadata & source code for tracked kernels in ERROR or dillingher-video
                pull_api = kaggle_get(
                    f'/kernels/pull?userName={urllib.parse.quote(owner)}&kernelSlug={urllib.parse.quote(kslug)}',
                    token,
                    runtime_secrets,
                    timeout=90,
                )
                pull_meta = None
                cell_summaries: List[Dict[str, Any]] = []
                if isinstance(pull_api.get('body'), dict):
                    pull_meta = pull_api['body'].get('metadata')
                    blob = pull_api['body'].get('blob')
                    if isinstance(blob, dict) and isinstance(blob.get('source'), str):
                        src_str = redact(blob['source'], runtime_secrets)
                        (sources_dir / f'{safe_name}.source.txt').write_text(src_str[:200_000], encoding='utf-8')
                        try:
                            nb = json.loads(src_str)
                            if isinstance(nb, dict) and isinstance(nb.get('cells'), list):
                                for idx, cell in enumerate(nb['cells']):
                                    csrc = ''.join(cell.get('source') or []) if isinstance(cell.get('source'), list) else str(cell.get('source') or '')
                                    outputs_preview = []
                                    for co in (cell.get('outputs') or [])[:6]:
                                        if not isinstance(co, dict):
                                            continue
                                        otype = co.get('output_type')
                                        if otype == 'error':
                                            outputs_preview.append({
                                                'type': 'error',
                                                'ename': co.get('ename'),
                                                'evalue': co.get('evalue'),
                                                'traceback': (co.get('traceback') or [])[-12:],
                                            })
                                        elif otype == 'stream':
                                            stxt = ''.join(co.get('text') or []) if isinstance(co.get('text'), list) else str(co.get('text') or '')
                                            outputs_preview.append({
                                                'type': 'stream',
                                                'name': co.get('name'),
                                                'tail': stxt[-1000:],
                                            })
                                    cell_summaries.append({
                                        'index': idx,
                                        'cell_type': cell.get('cell_type'),
                                        'source_len': len(csrc),
                                        'source_preview': csrc[:500],
                                        'outputs': outputs_preview,
                                    })
                        except json.JSONDecodeError:
                            cell_summaries.append({'index': 0, 'cell_type': 'script', 'source_len': len(src_str), 'source_preview': src_str[:1200]})

                detail = {
                    'slug': slug,
                    'state': state_str,
                    'failureMessage': failure_msg,
                    'outputApiStatus': out_api['statusCode'],
                    'outputFilesCount': len(files_list),
                    'outputFiles': files_list[:40],
                    'apiLogLength': len(log_text),
                    'apiLogHead': log_text[:3000],
                    'apiLogTail': log_text[-6000:] if len(log_text) > 3000 else '',
                    'cliOutput': cli_out,
                    'cliOutputFiles': cli_out_files[:40],
                    'pullApiStatus': pull_api['statusCode'],
                    'pullMetadata': pull_meta,
                    'cellCount': len(cell_summaries),
                    'cells': cell_summaries,
                }
                if 'COMPLETE' in state_str:
                    report['kaggle']['completedArtifacts'][slug] = detail
                else:
                    report['kaggle']['errorDiagnostics'][slug] = detail

        # Datasets (read-only)
        ds_owner, ds_slug = MODEL_DATASET.split('/', 1)
        report['kaggle']['modelDataset'] = kaggle_get(
            f'/datasets/view/{urllib.parse.quote(ds_owner)}/{urllib.parse.quote(ds_slug)}',
            token,
            runtime_secrets,
        )
        my_ds = kaggle_get('/datasets/list?mine=true&pageSize=30', token, runtime_secrets)
        if isinstance(my_ds.get('body'), list):
            report['kaggle']['myDatasets'] = [
                {
                    'ref': d.get('ref'),
                    'title': d.get('title'),
                    'totalBytes': d.get('totalBytes'),
                    'lastUpdated': d.get('lastUpdated'),
                    'isPrivate': d.get('isPrivate'),
                }
                for d in my_ds['body']
                if isinstance(d, dict)
            ]
        else:
            report['kaggle']['myDatasets'] = my_ds

    if args.preview_url:
        report['preview'] = inspect_preview(args.preview_url, runtime_secrets)

    report_path = out_dir / 'kaggle-inspect-report.json'
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding='utf-8')

    # Print concise sanitized summary to stdout
    print(f'=== DILLINGHER READ-ONLY INSPECT ({report["generatedAt"]}) ===')
    print('Secret presence (booleans only):', json.dumps(secret_presence))
    print('\n--- Tracked Kaggle Kernels ---')
    for slug in TRACKED_KERNELS:
        st = report['kaggle']['trackedStatuses'].get(slug, {})
        api_body = (st.get('apiStatus') or {}).get('body') or {}
        if isinstance(api_body, dict):
            print(f'  {slug}: status={api_body.get("status")} failureMessage={api_body.get("failureMessage")!r}')
        else:
            print(f'  {slug}: api={st.get("apiStatus")}')
    print('\n--- Other Account Kernels ---')
    for slug, st in report['kaggle']['allKernelStatuses'].items():
        if slug in TRACKED_KERNELS:
            continue
        api_body = (st.get('apiStatus') or {}).get('body') or {}
        if isinstance(api_body, dict):
            print(f'  {slug}: status={api_body.get("status")} failureMessage={api_body.get("failureMessage")!r}')
    if report['kaggle']['errorDiagnostics']:
        print('\n--- Error Kernel Details ---')
        for slug, det in report['kaggle']['errorDiagnostics'].items():
            print(f'*** {slug} (state={det["state"]}, apiLogLen={det["apiLogLength"]}, cells={det["cellCount"]}) ***')
            if det['failureMessage']:
                print('  failureMessage:', det['failureMessage'])
            meta = det.get('pullMetadata') or {}
            if isinstance(meta, dict):
                print('  metadata:', json.dumps({
                    k: meta.get(k) for k in (
                        'id', 'title', 'language', 'kernelType', 'isPrivate', 'enableGpu',
                        'enableTpu', 'enableInternet', 'datasetDataSources', 'kernelDataSources',
                        'currentVersionNumber', 'machineShape',
                    )
                }, ensure_ascii=False))
            tail = det.get('apiLogTail') or det.get('apiLogHead') or ''
            if tail:
                print('  --- LOG TAIL (last 3500 chars) ---')
                print(tail[-3500:])
    if report['preview']:
        print('\n--- Preview Probe ---')
        print(json.dumps(report['preview'], indent=2, ensure_ascii=False)[:3500])

    print(f'\nSaved full sanitized report to: {report_path}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())

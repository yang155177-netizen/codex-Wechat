from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

from steerwx.config import AppConfig, load_config, resolve_configured_project
from steerwx.runtime import local_app_data


@dataclass(slots=True)
class CodexResult:
    ok: bool
    project: Path
    message: str
    returncode: int
def find_codex(configured: Path | None = None) -> Path:
    configured = configured or os.getenv("STEERWX_CODEX") or os.getenv("CLAWBRIDGE_CODEX")
    if configured:
        path = Path(configured).expanduser()
        if path.suffix.lower() in {".cmd", ".bat"}:
            raise RuntimeError("Configure a native Codex executable, not a batch wrapper")
        if path.is_file():
            return path.resolve()
        raise RuntimeError("Configured Codex executable not found")
    discovered = shutil.which("codex")
    if discovered and Path(discovered).suffix.lower() not in {".cmd", ".bat"}:
        return Path(discovered)
    bundled = Path.home() / ".codex" / ".sandbox-bin" / "codex.exe"
    if bundled.exists():
        return bundled
    raise RuntimeError("Codex CLI not found")


def run_readonly(
    project_name: str,
    prompt: str,
    timeout: int = 900,
    *,
    config: AppConfig | None = None,
    output_path: Path | None = None,
) -> CodexResult:
    config = config or load_config()
    project = resolve_configured_project(config, project_name)
    codex = find_codex(config.codex_executable) if config.codex_executable else find_codex()
    persistent = output_path is not None
    temp_root = local_app_data() / "tmp"
    temp_root.mkdir(parents=True, exist_ok=True)
    if output_path is None:
        with tempfile.NamedTemporaryFile(
            mode="w", suffix=".txt", prefix="codex-last-", dir=temp_root,
            delete=False, encoding="utf-8"
        ) as handle:
            output_path = Path(handle.name)
    else:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text("", encoding="utf-8")
    command = [
        str(codex), "exec", "--sandbox", "read-only", "--color", "never",
        "-c", 'approval_policy="never"', "-C", str(project), "-o", str(output_path), "--", prompt,
    ]
    try:
        completed = subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            shell=False,
            env=child_environment(),
        )
    except subprocess.TimeoutExpired:
        if not persistent:
            output_path.unlink(missing_ok=True)
        return CodexResult(False, project, "Codex 执行超时。", 124)
    try:
        final = output_path.read_text(encoding="utf-8").strip()
    except OSError:
        final = ""
    try:
        if not persistent:
            output_path.unlink(missing_ok=True)
    except OSError:
        pass
    if completed.returncode == 0 and final:
        return CodexResult(True, project, final, 0)
    fallback = (completed.stderr or completed.stdout or final or "Codex 未返回结果").strip()
    return CodexResult(False, project, fallback[-2000:], completed.returncode)


from steerwx.adapters.codex_runner import child_environment, run_task  # noqa: E402,F401

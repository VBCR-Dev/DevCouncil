"""Semgrep peer adapter plugin with explicit `--lang` language targeting."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable

from ..base import (
    CommandSpec,
    HelpProbe,
    PeerAdapterPlugin,
    PeerCapabilities,
    PeerContext,
    PreflightSpec,
    detect_repo_language,
)

_SEMGREP_LANG_MAP: dict[str, str] = {
    "python": "python",
    "go": "go",
    "rust": "rust",
    "typescript": "typescript",
    "javascript": "javascript",
    "java": "java",
    "c": "c",
    "cpp": "cpp",
    "ruby": "ruby",
    "swift": "swift",
    "kotlin": "kotlin",
}

# Override Semgrep's built-in default.semgrepignore (which skips test/, tests/,
# testsuite/, and *_test.go) during blast-radius scans while retaining non-test
# build/dependency exclusions.
_BLAST_SEMGREPIGNORE = "\n".join(
    [
        "node_modules/",
        "build/",
        "dist/",
        "vendor/",
        ".venv/",
        "venv/",
        "target/",
        "__pycache__/",
        ".git/",
        "*.min.js",
        ".DS_Store",
        "",
    ]
)


def _semgrep_lang(ctx: PeerContext) -> str:
    lang = detect_repo_language(ctx.root, explicit=ctx.language, def_file=ctx.def_file)
    if lang not in _SEMGREP_LANG_MAP:
        raise ValueError(f"Unsupported Semgrep language: {lang!r}")
    return _SEMGREP_LANG_MAP[lang]


def _semgrep_def_pattern(lang: str, symbol: str) -> str:
    if lang == "python":
        return f"def {symbol}(...): ..."
    if lang == "go":
        return f"func {symbol}(...) {{ ... }}"
    if lang == "rust":
        return f"fn {symbol}(...) {{ ... }}"
    if lang in ("typescript", "javascript"):
        return f"function {symbol}(...) {{ ... }}"
    if lang == "kotlin":
        return f"fun {symbol}(...) {{ ... }}"
    if lang == "ruby":
        return f"def {symbol}(...) ... end"
    return f"{symbol}(...)"


class SemgrepPlugin(PeerAdapterPlugin):
    name = "semgrep"
    accuracy_name = "semgrep"
    arm = "peer_semgrep"
    label = "Semgrep"
    peer_group = "code_intelligence"
    default_binary = "semgrep"
    aliases = ()
    version_args = ("--version",)

    def capabilities(self) -> PeerCapabilities:
        return PeerCapabilities(
            cli_search=True,
            cli_callers=False,
            mcp_server=False,
            incremental_edit=False,
            daemon_mode=False,
        )

    def env_overrides(self, state: Path) -> dict[str, str]:
        return {
            "SEMGREP_SEND_METRICS": "off",
            "SEMGREP_VERSION_CACHE_PATH": str(state / "semgrep" / "version"),
        }

    def preflight_spec(self, ctx: PeerContext | None = None) -> PreflightSpec:
        return PreflightSpec(
            version_args=("--version",),
            help_probes=(
                HelpProbe(("--help",), ("scan",), "scan subcommand"),
                HelpProbe(("scan", "--help"), ("--json", "--metrics", "--lang", "--pattern"), "scan flags"),
            ),
        )

    def build_command(self, ctx: PeerContext, *, cold: bool = False) -> CommandSpec | None:
        return None

    def search_command(self, ctx: PeerContext, query: str) -> CommandSpec:
        lang = _semgrep_lang(ctx)
        return CommandSpec(
            argv=[
                ctx.binary, "scan",
                "--json",
                "--metrics", "off", "--disable-version-check",
                "--lang", lang,
                "--pattern", _semgrep_def_pattern(lang, query),
                ".",  # relative to cwd, so result paths are too
            ],
            cwd=ctx.root,
        )

    def callers_command(self, ctx: PeerContext, symbol: str) -> CommandSpec | None:
        # Semgrep is a pattern matcher rather than a call-graph resolver.
        return None

    def blast_pattern_command(self, ctx: PeerContext, symbol: str) -> CommandSpec:
        """Language-scoped call-pattern scan used for blast-radius comparison in run_accuracy.py."""
        # One --pattern cannot also match a method call, so write both as a rule.
        rule = {"rules": [{
            "id": "callers", "message": "call", "severity": "INFO", "languages": [_semgrep_lang(ctx)],
            "pattern-either": [{"pattern": f"{symbol}(...)"}, {"pattern": f"$RECEIVER.{symbol}(...)"}],
        }]}
        config = ctx.state / "semgrep-callers.json"
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text(json.dumps(rule), encoding="utf-8")
        return CommandSpec(
            argv=[
                ctx.binary, "scan",
                "--json",
                "--metrics", "off", "--disable-version-check",
                "--config", str(config),
                str(ctx.root),
            ],
            cwd=ctx.root,
        )

    def execute_blast_callers(
        self,
        ctx: PeerContext,
        symbol: str,
        def_file: str,
        run_subprocess: Callable[[list[str], Path, dict[str, str], float], Any],
        *,
        timeout: float = 120.0,
    ) -> dict[str, Any]:
        import os
        import time

        try:
            spec = self.blast_pattern_command(
                PeerContext(
                    binary=ctx.binary,
                    root=ctx.root,
                    state=ctx.state,
                    project=ctx.project,
                    language=ctx.language,
                    def_file=def_file,
                ),
                symbol,
            )
        except ValueError as exc:
            return {
                "ok": False,
                "error": str(exc),
                "files": [],
                "wall_s": 0.0,
            }

        semgrepignore_path = ctx.root / ".semgrepignore"
        prior_symlink_target: str | None = None
        prior_semgrepignore: bytes | None = None
        had_semgrepignore = False
        if semgrepignore_path.is_symlink():
            had_semgrepignore = True
            prior_symlink_target = os.readlink(semgrepignore_path)
        elif semgrepignore_path.exists():
            had_semgrepignore = True
            prior_semgrepignore = semgrepignore_path.read_bytes()

        try:
            if prior_symlink_target is not None:
                semgrepignore_path.unlink()
            semgrepignore_path.write_text(_BLAST_SEMGREPIGNORE, encoding="utf-8")
            t0 = time.perf_counter()
            proc = run_subprocess(spec.argv, ctx.root, self.env_overrides(ctx.state), timeout)
            wall = time.perf_counter() - t0
        finally:
            if had_semgrepignore:
                if prior_symlink_target is not None:
                    if semgrepignore_path.exists() or semgrepignore_path.is_symlink():
                        semgrepignore_path.unlink()
                    semgrepignore_path.symlink_to(prior_symlink_target)
                elif prior_semgrepignore is not None:
                    semgrepignore_path.write_bytes(prior_semgrepignore)
            elif semgrepignore_path.exists() or semgrepignore_path.is_symlink():
                semgrepignore_path.unlink()
        if proc.returncode != 0:
            return {
                "ok": False,
                "error": (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()[-300:],
                "files": [],
                "wall_s": wall,
            }
        try:
            payload = json.loads(proc.stdout)
        except json.JSONDecodeError as exc:
            return {"ok": False, "error": f"invalid semgrep JSON: {exc}", "files": [], "wall_s": wall}
        files: set[str] = set()
        wt_resolved = ctx.root.resolve()
        for row in payload.get("results") or []:
            if not isinstance(row, dict) or not isinstance(row.get("path"), str):
                continue
            p = Path(row["path"])
            if p.is_absolute():
                try:
                    rel = p.resolve().relative_to(wt_resolved).as_posix()
                except ValueError:
                    continue
            else:
                rel = row["path"].replace("\\", "/").lstrip("./")
            if rel and rel != def_file:
                files.add(rel)
        return {"ok": True, "error": None, "files": sorted(files), "wall_s": wall}


PLUGIN = SemgrepPlugin()

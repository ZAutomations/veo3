"""Obtain a text-only scene replacement from the configured Codex CLI."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile

from workspace_auto_repair import cli_profile_env, provider_command, repair_command


def author():
    root = Path(__file__).resolve().parent
    config = root / 'logs/desktop/auto_repair_settings.json'
    settings = json.loads(config.read_text(encoding='utf-8-sig')) if config.exists() else {}
    if settings.get('enabled') is not True or settings.get('provider', 'codex') != 'codex':
        return {'text': None}
    prefix = provider_command('codex')
    if not prefix:
        raise ValueError('Codex CLI unavailable')
    request = json.load(sys.stdin)
    fields = {key: {'type': 'string'} for key in ('decision', 'setting', 'ending', 'audio')}
    fields['beats'] = {'type': 'array', 'items': {'type': 'string'}}
    schema = {'type': 'object', 'properties': fields, 'required': list(fields), 'additionalProperties': False}
    with tempfile.TemporaryDirectory(prefix='vids-revision-') as folder:
        isolated = Path(folder)
        schema_file = isolated / 'schema.json'
        report = isolated / 'report.json'
        schema_file.write_text(json.dumps(schema), encoding='utf-8')
        command = repair_command(prefix, 'codex', settings.get('model', ''), isolated, schema_file, report)
        # This sandbox is an intentionally empty temporary directory.
        command.insert(-1, '--skip-git-repo-check')
        prompt = (request['system'] + '\nReturn text only. Do not use tools or edit files. '
                  'For review use empty values in the remaining fields.\nStory data:\n' +
                  json.dumps(request['facts'], ensure_ascii=False))
        subprocess.run(command, cwd=isolated, input=prompt.encode('utf-8'), capture_output=True,
                       check=True, timeout=110, env=cli_profile_env(root, 'codex'),
                       creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        return {'text': report.read_text(encoding='utf-8')}


if __name__ == '__main__':
    try:
        print(json.dumps(author()))
    except (OSError, ValueError, subprocess.SubprocessError):
        print(json.dumps({'error': 'Codex Auto Repair could not author a revision. Check its CLI sign-in and selected model.'}))

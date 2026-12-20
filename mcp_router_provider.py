from pathlib import Path
import base64
import ctypes
from ctypes import wintypes
import ipaddress
import json
import os
import socket
import sys
import tempfile
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

DEFAULT_ENDPOINT = 'https://co.agentrouter.org/v1'
SETTINGS = Path(__file__).resolve().parent / 'logs' / 'desktop' / 'mcp_router.json'


def config():
    try:
        saved = json.loads(SETTINGS.read_text(encoding='utf-8'))
        return saved if isinstance(saved, dict) else {}
    except (OSError, ValueError):
        return {}


def public_config():
    saved = config()
    return dict(endpoint=saved.get('endpoint', DEFAULT_ENDPOINT), model=saved.get('model', ''),
                configured=bool(saved.get('secret')), useForRevisions=saved.get('useForRevisions') is True)


def protect(value, decrypt=False):
    if sys.platform != 'win32':
        raise ValueError('Secure API key storage requires Windows.')
    class Blob(ctypes.Structure):
        _fields_ = [('size', wintypes.DWORD), ('data', ctypes.POINTER(ctypes.c_ubyte))]
    payload = base64.b64decode(value, validate=True) if decrypt else value.encode('utf-8')
    buffer = ctypes.create_string_buffer(payload)
    source = Blob(len(payload), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ubyte)))
    result = Blob()
    method = ctypes.windll.crypt32.CryptUnprotectData if decrypt else ctypes.windll.crypt32.CryptProtectData
    if not method(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result)):
        raise ValueError('Windows could not access the locally protected API key.')
    try:
        output = ctypes.string_at(result.data, result.size)
        return output.decode('utf-8') if decrypt else base64.b64encode(output).decode('ascii')
    finally:
        free = ctypes.windll.kernel32.LocalFree
        free.argtypes = [ctypes.c_void_p]
        free.restype = ctypes.c_void_p
        free(result.data)


def endpoint_url(value):
    try:
        url = urlsplit(value)
        if (url.scheme != 'https' or not url.hostname or url.username is not None or url.password is not None
                or url.query or url.fragment or url.port not in (None, 443)
                or not url.hostname.count('.') or any(c.isspace() for c in value)):
            raise ValueError()
    except (ValueError, TypeError):
        raise ValueError('Enter a public HTTPS base URL or full Chat Completions endpoint.')
    try:
        addresses = {answer[4][0] for answer in socket.getaddrinfo(url.hostname, 443, type=socket.SOCK_STREAM)}
        if not addresses or any(not ipaddress.ip_address(address).is_global for address in addresses):
            raise ValueError('The endpoint must resolve to a public address.')
    except OSError:
        raise ValueError('The endpoint host could not be resolved.')
    clean = value.rstrip('/')
    return clean if clean.endswith('/chat/completions') else clean + '/chat/completions'


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def authorization_error(error):
    # Report recognized causes without exposing the provider payload or echoed credentials.
    try:
        payload = json.loads(error.read(8192))
        detail = payload.get('error', payload.get('msg', payload))
        if isinstance(detail, dict):
            detail = ' '.join(str(detail.get(field, '')) for field in ('code', 'type', 'message'))
        detail = str(detail).lower().replace('_', ' ').replace('-', ' ')
    except (ValueError, OSError, AttributeError):
        detail = ''
    if any(term in detail for term in ('unauthorized client', 'unsupported client', 'client not allowed', 'claude code only', 'only supports claude', 'official client')):
        reason = 'Provider rejected the API client.'
    elif any(term in detail for term in ('invalid token', 'invalid api key', 'incorrect api key', 'token not found', '无效的令牌')):
        reason = 'Provider reported that the API key or token is invalid for this endpoint.'
    elif any(term in detail for term in ('expired', '过期')):
        reason = 'Provider reported expired credentials.'
    elif any(term in detail for term in ('model not allowed', 'model access', 'model permission')):
        reason = 'Provider denied access to the requested model.'
    elif error.code == 401:
        reason = 'Provider could not authenticate this request.'
    else:
        reason = 'Provider denied permission for this request.'
    return f'{reason} (HTTP {error.code})'


def completion(endpoint, key, model, messages, json_only=False):
    data = dict(model=model, messages=messages, max_tokens=2400 if json_only else 512)
    request = Request(endpoint_url(endpoint), data=json.dumps(data).encode('utf-8'),
                      headers={'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'})
    try:
        with build_opener(NoRedirect()).open(request, timeout=25) as stream:
            result = json.loads(stream.read(262145))
    except HTTPError as exc:
        if exc.code in (401, 403):
            raise ValueError(authorization_error(exc)) from None
        if exc.code == 429:
            raise ValueError('Provider rate limit or quota prevented verification (HTTP 429).')
        if 300 <= exc.code < 400:
            raise ValueError('Endpoint redirects. Enter the final HTTPS URL for the provider.')
        raise ValueError(f'Endpoint or model request failed (HTTP {exc.code}).')
    except (URLError, TimeoutError):
        raise ValueError('The endpoint could not be reached or timed out.')
    except (ValueError, OSError):
        raise ValueError('The endpoint did not return valid JSON.')
    try:
        text = result['choices'][0]['message']['content']
        if not isinstance(text, str) or not text.strip():
            raise ValueError()
        return text.strip()
    except (IndexError, KeyError, TypeError, ValueError):
        raise ValueError('The selected model returned no usable chat response.')


def verify_settings(body, send=completion):
    old = config()
    endpoint = str(body.get('endpoint', '')).strip()
    model = str(body.get('model', '')).strip()
    key = str(body.get('apiKey', '')).strip()
    if not (1 <= len(model) <= 160) or any(c.isspace() for c in model):
        raise ValueError('Enter the exact provider model ID.')
    if not key:
        if not old.get('secret') or endpoint != old.get('endpoint'):
            raise ValueError('Enter the API key for this endpoint.')
        key = protect(old['secret'], decrypt=True)
    if len(key) > 1000 or any(c.isspace() for c in key):
        raise ValueError('Enter a valid API key without spaces.')
    send(endpoint, key, model, [{'role': 'user', 'content': 'Reply only with OK.'}])
    saved = dict(endpoint=endpoint, model=model, secret=protect(key),
                 useForRevisions=body.get('useForRevisions') is True)
    SETTINGS.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=SETTINGS.parent, delete=False) as stream:
        temporary = Path(stream.name)
        json.dump(saved, stream)
    try:
        os.replace(temporary, SETTINGS)
    finally:
        temporary.unlink(missing_ok=True)
    return dict(endpoint=endpoint, model=model, configured=True, verified=True,
                useForRevisions=body.get('useForRevisions') is True)


def revision():
    saved = config()
    if saved.get('useForRevisions') is not True:
        return {'enabled': False}
    request = json.load(sys.stdin)
    output = completion(saved['endpoint'], protect(saved['secret'], decrypt=True), saved['model'],
                        [{'role': 'system', 'content': request['system']},
                         {'role': 'user', 'content': request['facts']}], json_only=True)
    return {'enabled': True, 'text': output}


if __name__ == '__main__':
    try:
        print(json.dumps(revision()))
    except Exception:
        print(json.dumps({'enabled': True, 'failed': True}))

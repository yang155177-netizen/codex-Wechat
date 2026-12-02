"""Bounded iLink attachment transport. Inbound files remain opaque quarantine data.

Protocol reference: zgat/dsh-wechat e6528539 lib/ilink/{api,media,crypto}.js.
ECB is required by the wire protocol; it provides no authenticity guarantee.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
from urllib.parse import urlencode, urlsplit
from uuid import uuid4

from steerwx.channels.weixin import accepted_response

from cryptography.hazmat.primitives import padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

MAX_BYTES = 20 * 1024 * 1024
GATEWAY = 'ilinkai.weixin.qq.com'
CDN = 'novac2c.cdn.weixin.qq.com'
CDN_BASE = f'https://{CDN}/c2c'


class MediaError(ValueError):
    """An attachment failed protocol or safety validation."""


def decode_key(value: str) -> bytes:
    if not isinstance(value, str) or not value or len(value) > 64:
        raise MediaError('Missing or invalid AES key')
    if re.fullmatch(r'[0-9a-fA-F]{32}', value):
        return bytes.fromhex(value)
    try:
        raw = base64.b64decode(value, validate=True)
        if len(raw) == 16:
            return raw
        if re.fullmatch(rb'[0-9a-fA-F]{32}', raw):
            return bytes.fromhex(raw.decode('ascii'))
    except (ValueError, UnicodeError):
        pass
    raise MediaError('Invalid AES key encoding')


def encrypt(data: bytes, key: bytes) -> bytes:
    if len(key) != 16:
        raise MediaError('AES key must be 16 bytes')
    padder = padding.PKCS7(128).padder()
    padded = padder.update(data) + padder.finalize()
    cipher = Cipher(algorithms.AES(key), modes.ECB()).encryptor()
    return cipher.update(padded) + cipher.finalize()


def decrypt(data: bytes, key: bytes) -> bytes:
    if len(key) != 16 or not data or len(data) % 16:
        raise MediaError('Invalid encrypted attachment')
    try:
        cipher = Cipher(algorithms.AES(key), modes.ECB()).decryptor()
        padded = cipher.update(data) + cipher.finalize()
        unpadder = padding.PKCS7(128).unpadder()
        return unpadder.update(padded) + unpadder.finalize()
    except ValueError as exc:
        raise MediaError('Attachment decryption failed') from exc


def _url(value: str, host: str) -> str:
    try:
        parts = urlsplit(value)
        valid = (parts.scheme == 'https' and parts.hostname == host
                 and parts.port in (None, 443) and not parts.username
                 and not parts.password and not parts.fragment
                 and not any(ord(c) <= 32 or c == '\\' for c in value))
    except (TypeError, ValueError):
        valid = False
    if not valid:
        raise MediaError('Attachment URL is not an allowed HTTPS endpoint')
    return value


def _filename(value: object) -> str:
    name = re.split(r'[/\\]', str(value or 'attachment'))[-1]
    name = re.sub(r'[\x00-\x1f\x7f:*?"<>|]', '_', name)[:100].rstrip('. ')
    if not name or name in ('.', '..'):
        name = 'attachment'
    if re.match(r'^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\.|$)', name, re.I):
        name = '_' + name
    return f'{uuid4().hex}-{name}.quarantine'


def _no_links(path: Path) -> None:
    # Check every ancestor, including Windows junction/reparse points.
    for part in (path, *path.parents):
        try:
            info = part.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400:
            raise MediaError('Attachment paths may not contain links or junctions')


def _local_path(value: Path | str) -> Path:
    raw = os.fspath(value).replace('\\', '/')
    # Reject Windows UNC/device namespaces before normalization or any I/O.
    if raw.startswith('//'):
        raise MediaError('Attachment paths must be local filesystem paths')
    tail = raw[2:] if re.match(r'^[A-Za-z]:', raw) else raw
    if ':' in tail or '\x00' in raw:
        raise MediaError('Attachment paths may not contain alternate data streams')
    return Path(os.path.abspath(value))


def _status(response) -> None:
    if not 200 <= response.status_code < 300:
        raise MediaError('Attachment HTTP request was rejected')


class MediaClient:
    def __init__(self, client, token: str, base_url: str) -> None:
        self.http = client.http
        self.token = token
        self.base_url = _url(base_url.rstrip('/'), GATEWAY)
        parts = urlsplit(self.base_url)
        if parts.path or parts.query:
            raise MediaError('Gateway must be an HTTPS origin')

    def _post(self, action: str, body: dict) -> dict:
        headers = {
            'Content-Type': 'application/json',
            'AuthorizationType': 'ilink_bot_token',
            'Authorization': f'Bearer {self.token}',
            'X-WECHAT-UIN': base64.b64encode(str(secrets.randbits(32)).encode()).decode(),
            'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': '1',
        }
        response = self.http.post(
            _url(f'{self.base_url}/ilink/bot/{action}', GATEWAY),
            headers=headers, json={**body, 'base_info': {'channel_version': '1.0.0'}},
            timeout=(15, 60), allow_redirects=False, stream=True,
        )
        try:
            _status(response)
            envelope = bytearray()
            for chunk in response.iter_content(chunk_size=16 * 1024):
                if len(envelope) + len(chunk) > 64 * 1024:
                    raise MediaError('Attachment response envelope exceeds the size limit')
                envelope.extend(chunk)
            try:
                data = json.loads(envelope)
            except (ValueError, UnicodeError) as exc:
                raise MediaError('Invalid attachment response envelope') from exc
            if not accepted_response(data, 'upload_param' if action == 'getuploadurl' else 'message_id'):
                raise MediaError('Missing attachment acceptance status')
            for field in ('ret', 'errcode'):
                if field in data and (type(data[field]) is not int or data[field] != 0):
                    raise MediaError('Attachment API rejected the request')
            return data
        finally:
            response.close()

    def send_file(self, owner: str, context: str, path: Path | str) -> str:
        if not owner or not context:
            raise MediaError('Attachment needs an owner and reply context')
        path = _local_path(path)
        _no_links(path)
        with path.open('rb') as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
                raise MediaError('Attachment is not a regular file within the size limit')
            raw = source.read(MAX_BYTES + 1)
            if len(raw) > MAX_BYTES or len(raw) != info.st_size:
                raise MediaError('Attachment changed size or exceeds the limit')
        key = secrets.token_bytes(16)
        ciphertext = encrypt(raw, key)
        filekey = secrets.token_hex(16)
        digest = hashlib.md5(raw, usedforsecurity=False).hexdigest()
        reservation = self._post('getuploadurl', {
            'filekey': filekey, 'media_type': 3, 'to_user_id': owner,
            'rawsize': len(raw), 'rawfilemd5': digest, 'filesize': len(ciphertext),
            'no_need_thumb': True, 'aeskey': key.hex(),
        })
        param = reservation.get('upload_param')
        if not isinstance(param, str) or not param:
            raise MediaError('Missing CDN upload slot')
        upload_url = reservation.get('upload_full_url') or f'{CDN_BASE}/upload?{urlencode({"encrypted_query_param": param, "filekey": filekey})}'
        response = self.http.post(_url(upload_url, CDN), data=ciphertext,
                                  headers={'Content-Type': 'application/octet-stream', 'Content-Length': str(len(ciphertext))},
                                  timeout=(15, 600), allow_redirects=False, stream=True)
        try:
            _status(response)
            reference = response.headers.get('x-encrypted-param')
            if not isinstance(reference, str) or not reference:
                raise MediaError('Missing uploaded attachment reference')
        finally:
            response.close()
        client_id = f'steerwx-{uuid4().hex}'
        self._post('sendmessage', {'msg': {
            'from_user_id': '', 'to_user_id': owner, 'client_id': client_id,
            'message_type': 2, 'message_state': 2, 'context_token': context,
            'item_list': [{'type': 4, 'file_item': {
                'file_name': path.name, 'len': str(len(raw)), 'md5': digest,
                'media': {'encrypt_query_param': reference,
                          'aes_key': base64.b64encode(key.hex().encode()).decode(), 'encrypt_type': 1},
            }}],
        }})
        return client_id

    def receive_items(self, items: list[dict], directory: Path | str) -> list[Path]:
        directory = _local_path(directory)
        _no_links(directory)
        paths = []
        for item in items:
            field = {2: 'image_item', 3: 'voice_item', 4: 'file_item', 5: 'video_item'}.get(item.get('type'))
            if not field:
                continue
            payload = item.get(field, {})
            media = payload.get('media', {})
            reference = media.get('encrypt_query_param')
            if not isinstance(reference, str) or not reference:
                raise MediaError('Missing attachment reference')
            if media.get('encrypt_type', 1) != 1:
                raise MediaError('Unsupported attachment encryption')
            for size_field in ('len', 'mid_size', 'video_size'):
                if size_field in payload:
                    try:
                        declared = int(payload[size_field])
                    except (ValueError, TypeError) as exc:
                        raise MediaError('Invalid declared attachment size') from exc
                    if declared < 0 or declared > MAX_BYTES + (16 if size_field == 'mid_size' else 0):
                        raise MediaError('Attachment exceeds the size limit')
            hexkey = payload.get('aeskey')
            if hexkey not in (None, '') and not (isinstance(hexkey, str) and re.fullmatch(r'[0-9a-fA-F]{32}', hexkey)):
                raise MediaError('Invalid hex attachment key')
            key = decode_key(hexkey or media.get('aes_key'))
            url = f'{CDN_BASE}/download?{urlencode({"encrypted_query_param": reference})}'
            response = self.http.get(_url(url, CDN), stream=True, timeout=(15, 60), allow_redirects=False)
            try:
                _status(response)
                encrypted = bytearray()
                for chunk in response.iter_content(chunk_size=64 * 1024):
                    if len(encrypted) + len(chunk) > MAX_BYTES + 16:
                        raise MediaError('Attachment exceeds the streaming size limit')
                    encrypted.extend(chunk)
            finally:
                response.close()
            raw = decrypt(bytes(encrypted), key)
            if len(raw) > MAX_BYTES:
                raise MediaError('Decrypted attachment exceeds the size limit')
            if 'len' in payload and int(payload['len']) != len(raw):
                raise MediaError('Attachment length mismatch')
            if payload.get('md5') and payload['md5'].lower() != hashlib.md5(raw, usedforsecurity=False).hexdigest():
                raise MediaError('Attachment digest mismatch')
            _no_links(directory)
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
            _no_links(directory)
            target = directory / _filename(payload.get('file_name'))
            fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o600)
            try:
                with os.fdopen(fd, 'wb') as destination:
                    destination.write(raw)
            except BaseException:
                target.unlink(missing_ok=True)
                raise
            paths.append(target)
        return paths

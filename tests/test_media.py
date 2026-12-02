import base64
import json
from types import SimpleNamespace

import pytest

from steerwx.channels.media import MediaClient, MediaError, decode_key, encrypt, decrypt


class Response:
    def __init__(self, body=None, data=b'', status=200, headers=None):
        self.body = body
        self.data = data
        self.status_code = status
        self.headers = headers or {}
        self.closed = False

    def json(self):
        return self.body

    def iter_content(self, chunk_size):
        data = json.dumps(self.body).encode() if self.body is not None else self.data
        for i in range(0, len(data), chunk_size):
            yield data[i:i + chunk_size]

    def close(self):
        self.closed = True


class HTTP:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def post(self, url, **kwargs):
        self.calls.append((url, kwargs))
        assert kwargs['allow_redirects'] is False
        return self.responses.pop(0)

    get = post


def client(responses):
    http = HTTP(responses)
    return MediaClient(SimpleNamespace(http=http), 'token', 'https://ilinkai.weixin.qq.com'), http


def test_key_encodings_and_roundtrip():
    key = bytes(range(16))
    for encoded in (key.hex(), base64.b64encode(key).decode(), base64.b64encode(key.hex().encode()).decode()):
        assert decode_key(encoded) == key
    for data in (b'', b'hello', b'x' * 16):
        assert decrypt(encrypt(data, key), key) == data
    with pytest.raises(MediaError):
        decrypt(b'not ciphertext', key)


@pytest.mark.parametrize('key', ['', 'abc', '!' * 24, 'g' * 32, None])
def test_malformed_keys(key):
    with pytest.raises(MediaError):
        decode_key(key)


@pytest.mark.parametrize('omit_zero_status', [False, True])
def test_upload_payload_and_acceptance(tmp_path, omit_zero_status):
    source = tmp_path / 'test.txt'
    source.write_bytes(b'hello')
    reservation = {'upload_param':'slot'} if omit_zero_status else {'ret':0,'upload_param':'slot'}
    acknowledgement = {'message_id':'accepted'} if omit_zero_status else {'ret':0}
    media, http = client([Response(reservation), Response(headers={'x-encrypted-param': 'download'}), Response(acknowledgement)])
    cid = media.send_file('owner', 'context', source)
    reserve = http.calls[0][1]['json']
    assert reserve['media_type'] == 3
    assert reserve['rawsize'] == 5 and reserve['filesize'] == 16
    assert decrypt(http.calls[1][1]['data'], bytes.fromhex(reserve['aeskey'])) == b'hello'
    msg = http.calls[2][1]['json']['msg']
    assert msg['client_id'] == cid and msg['context_token'] == 'context'
    assert msg['item_list'][0]['file_item']['len'] == '5'
    assert 'Authorization' not in http.calls[1][1]['headers']


def item(key, name='report.txt'):
    return {'type': 4, 'file_item': {'file_name': name, 'len': '5', 'media': {'encrypt_query_param': 'ref', 'aes_key': base64.b64encode(key).decode()}}}


def test_receive_safe_collision_free_quarantine(tmp_path):
    key = bytes(range(16))
    data = encrypt(b'hello', key)
    media, http = client([Response(data=data), Response(data=data)])
    paths = media.receive_items([item(key, '../CON:evil.exe'), item(key, '../CON:evil.exe')], tmp_path / 'quarantine')
    assert len(set(paths)) == 2
    for path in paths:
        assert path.parent == tmp_path / 'quarantine'
        assert ':' not in path.name and path.suffix == '.quarantine'
        assert path.read_bytes() == b'hello'


def test_failed_decrypt_writes_nothing(tmp_path):
    media, _ = client([Response(data=b'bad encrypted data')])
    with pytest.raises(MediaError):
        media.receive_items([item(bytes(16))], tmp_path)
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize('url', ['http://ilinkai.weixin.qq.com', 'https://evil.com', 'https://ilinkai.weixin.qq.com.evil.com', 'https://user@ilinkai.weixin.qq.com', 'https://ilinkai.weixin.qq.com:444'])
def test_bad_gateway(url):
    with pytest.raises(MediaError):
        MediaClient(SimpleNamespace(http=HTTP([])), 'token', url)


@pytest.mark.parametrize('body', [{'ret': -1}, {'ret': 0, 'errcode': -14}, {'ret': '0'}, {}, {'ret': False}])
def test_reject_error_envelopes(tmp_path, body):
    source = tmp_path / 'x'
    source.write_bytes(b'a')
    media, _ = client([Response(body)])
    with pytest.raises(MediaError):
        media.send_file('owner', 'context', source)


def test_redirect_and_untrusted_upload_url(tmp_path):
    source = tmp_path / 'x'
    source.write_bytes(b'a')
    for response in [Response(status=302), Response({'ret': 0, 'upload_param': 'a', 'upload_full_url': 'https://evil.com/upload'})]:
        media, http = client([response])
        with pytest.raises(MediaError):
            media.send_file('owner', 'context', source)
        assert len(http.calls) == 1


def test_streaming_limit_and_outgoing_limit(tmp_path, monkeypatch):
    import steerwx.channels.media as module
    monkeypatch.setattr(module, 'MAX_BYTES', 32)
    response = Response(data=b'x' * 65, headers={'Content-Length': '1'})
    media, _ = client([response])
    with pytest.raises(MediaError):
        media.receive_items([item(bytes(16))], tmp_path)
    assert response.closed
    source = tmp_path / 'large'
    source.write_bytes(b'x' * 33)
    media, http = client([])
    with pytest.raises(MediaError):
        media.send_file('owner', 'context', source)
    assert not http.calls


def test_receive_redirect_and_length_mismatch(tmp_path):
    for response in (Response(status=307), Response(data=encrypt(b'wrong length', bytes(16)))):
        media, _ = client([response])
        with pytest.raises(MediaError):
            media.receive_items([item(bytes(16))], tmp_path)
        assert response.closed and not list(tmp_path.iterdir())


def test_receive_rejects_symlink_directory(tmp_path, monkeypatch):
    import stat
    from pathlib import Path
    original = Path.lstat
    target = tmp_path / 'linked'

    def simulated_link(path, *args, **kwargs):
        if path == target:
            return SimpleNamespace(st_mode=stat.S_IFLNK, st_file_attributes=0)
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, 'lstat', simulated_link)
    media, http = client([])
    with pytest.raises(MediaError):
        media.receive_items([item(bytes(16))], target)
    assert not http.calls


def test_sendmessage_error_never_returns_acceptance(tmp_path):
    source = tmp_path / 'test.txt'
    source.write_bytes(b'hello')
    media, _ = client([Response({'ret': 0, 'upload_param': 'slot'}), Response(headers={'x-encrypted-param': 'download'}), Response({'ret': 0, 'errcode': -14})])
    with pytest.raises(MediaError):
        media.send_file('owner', 'context', source)


@pytest.mark.parametrize('unsafe', [
    'report.txt:secret',
    'C:/reports/report.txt:secret',
    'C:/reports/report.txt::$DATA',
    r'\\server\share\report.txt',
    r'\\?\C:\reports\report.txt',
    r'\\.\C:\reports\report.txt',
    '//server/share/report.txt',
])
def test_send_rejects_ads_and_network_namespaces_before_access(unsafe, monkeypatch):
    from pathlib import Path

    def no_access(*args, **kwargs):
        pytest.fail('Unsafe path reached filesystem access')

    monkeypatch.setattr(Path, 'open', no_access)
    monkeypatch.setattr(Path, 'lstat', no_access)
    media, http = client([])
    with pytest.raises(MediaError):
        media.send_file('owner', 'context', unsafe)
    assert not http.calls


def test_empty_image_hex_key_uses_media_key(tmp_path):
    key = bytes(16)
    media, _ = client([Response(data=encrypt(b'hello', key))])
    attachment = item(key)
    attachment['file_item']['aeskey'] = ''
    assert media.receive_items([attachment], tmp_path)[0].read_bytes() == b'hello'


def test_json_envelope_is_streamed_and_capped(tmp_path):
    source = tmp_path / 'x'
    source.write_bytes(b'x')
    response = Response({'ret': 0, 'upload_param': 'x' * (1024 * 1024)})
    media, http = client([response])
    with pytest.raises(MediaError):
        media.send_file('owner', 'context', source)
    assert http.calls[0][1]['stream'] is True
    assert response.closed


def test_upload_response_is_not_buffered(tmp_path):
    source = tmp_path / 'x'
    source.write_bytes(b'x')
    media, http = client([Response({'ret': 0, 'upload_param': 'slot'}), Response(headers={'x-encrypted-param': 'download'}), Response({'ret': 0})])
    media.send_file('owner', 'context', source)
    assert all(kwargs['stream'] is True for _, kwargs in http.calls)

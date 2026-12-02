import pytest
from steerwx.channels.weixin import WeixinClient, API_BASE, ILinkStaleTokenError


class Response:
    status_code = 200
    def raise_for_status(self): pass
    def json(self): return {'ret':0,'errcode':-14}


class Session:
    def __init__(self): self.kwargs = None
    def post(self,url,**kwargs): self.kwargs=kwargs; return Response()


def test_send_errcode_failure_and_redirect_disabled():
    session = Session()
    with pytest.raises(ILinkStaleTokenError):
        WeixinClient(session).send_text('t',API_BASE,'u','c','hello')
    assert session.kwargs['allow_redirects'] is False


@pytest.mark.parametrize('url',['http://ilinkai.weixin.qq.com','https://evil.test','https://ilinkai.weixin.qq.com.evil.test','https://user@ilinkai.weixin.qq.com','https://ilinkai.weixin.qq.com:8443'])
def test_untrusted_gateway_is_rejected_before_http(url):
    session = Session()
    with pytest.raises(ValueError):
        WeixinClient(session).send_text('t',url,'u','c','hello')
    assert session.kwargs is None


def test_missing_login_owner_does_not_save(monkeypatch):
    from steerwx import cli
    from steerwx.channels.weixin import LoginResult, LoginSession
    class Store:
        def load(self): return None
        def save(self,*args): raise AssertionError('must not persist incomplete binding')
    class Client:
        def start_login(self,*args): return LoginSession('q','url')
        def poll_login(self,*args,**kwargs): return LoginResult('confirmed','token','bot',API_BASE,None)
    monkeypatch.setattr(cli,'CredentialStore',Store)
    monkeypatch.setattr(cli,'WeixinClient',Client)
    monkeypatch.setattr(cli,'_print_qr',lambda value:None)
    assert cli._login() == 2

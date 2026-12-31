# 代理传输测试用自签证书

本目录证书/私钥**仅用于回环集成测试**（TLS 校验与 SNI 行为），不是真实凭据或生产证书：

- `test-cert.pem` / `test-key.pem`：自签证书，SAN `DNS:localhost,IP:127.0.0.1`。
- `test-localhost-cert.pem` / `test-localhost-key.pem`：自签证书，SAN 仅 `DNS:localhost`（用于主机名不匹配反例）。

生成方式：

```bash
openssl req -x509 -newkey rsa:2048 -nodes -keyout test-key.pem -out test-cert.pem -days 3650 \
  -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"
openssl req -x509 -newkey rsa:2048 -nodes -keyout test-localhost-key.pem -out test-localhost-cert.pem -days 3650 \
  -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost"
```

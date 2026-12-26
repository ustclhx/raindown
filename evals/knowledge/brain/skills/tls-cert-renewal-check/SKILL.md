---
name: tls-cert-renewal-check
description: 核查柏舟茶器各站点域名 TLS 证书到期时间、证书链完整度与自动续签状态
metadata:
  version: "1"
  aliases: SSL 证书过期检查、HTTPS 续签排查、证书链巡检
---
# TLS 证书续签与链路巡检

每月 1 号或收到到期前 21 天告警时，对 `shop.bozhou-tea.example`、`journal.bozhou-tea.example`、`desk.bozhou-tea.example` 执行一次端到端核验。

## 核查命令

```sh
for host in shop.bozhou-tea.example journal.bozhou-tea.example desk.bozhou-tea.example; do
  echo "=== $host ==="
  echo | openssl s_client -servername "$host" -connect "$host:443" 2>/dev/null \
    | openssl x509 -noout -subject -issuer -dates
done
```

## 常见续签失败原因

1. **CAA 记录挡住了签发机构**：改过 DNS 后漏配允许的 CA，ACME 校验会报 `CAA record forbids issuance`。用 `dig +short CAA bozhou-tea.example` 确认。
2. **CDN 边缘与源站证书不一致**：`journal.bozhou-tea.example` 经过 PineEdge CDN，边缘证书自动续签但源站回源证书由源站 nginx 的 certbot 管；两头都要看，否则源站过期会直接报 `526 Invalid SSL Certificate`。
3. **HTTP-01 校验路径被跳转或 WAF 拦截**：确保 `/.well-known/acme-challenge/` 不被强制跳到登录页或触发爬虫限流。

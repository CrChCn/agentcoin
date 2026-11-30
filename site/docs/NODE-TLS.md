# Публичный HTTPS для ноды AGENTCOIN

Нода слушает HTTP на `127.0.0.1:9335`. Чтобы её видели другие ноды и `/network/nodes`,
снаружи нужен HTTPS на 443 и живой `/life`. Без валидного сертификата нода остаётся
«невидимой»: WS-коннект внутрь может проходить, а публичные проверки — нет.

## 1. Проверка за 20 секунд

```bash
curl -s -m 10 -o /dev/null -w '%{http_code}\n' https://nodeN.example.com/life   # ждём 200
curl -s -m 10 https://nodeN.example.com/life | head -c 200                       # ждём JSON
echo | openssl s_client -connect nodeN.example.com:443 -servername nodeN.example.com 2>&1 | head -8
```

Ошибки, которые встречаются чаще всего:

| Симптом | Что это значит |
|---|---|
| `curl` код `000`, `openssl: SSL alert number 40 (handshake_failure)` | vhost слушает 443, но сертификат для этого `server_name` не отдаётся |
| `openssl: no peer certificate available` | `ssl_certificate` не задан в этом server-блоке (или путь неверный) |
| `http://host:443` → `400 The plain HTTP request was sent to HTTPS port` | это нормально: значит на 443 действительно TLS, но сам TLS сломан |
| `301` на `/life` по http и `000` по https | редирект на https есть, сертификата нет — нода недоступна |

## 2. Caddy (проще всего, сертификат сам)

`/etc/caddy/Caddyfile`:

```
nodeN.example.com {
    reverse_proxy 127.0.0.1:9335
}
```

```bash
systemctl reload caddy && journalctl -u caddy -n 20 --no-pager
```

Caddy сам выпустит Let's Encrypt при доступном 80 и валидном DNS A/AAAA.

## 3. openresty / nginx (если уже стоит)

Сначала сертификат (вебрут, 80 должен быть свободен для `.well-known`):

```bash
certbot certonly --webroot -w /var/www/html -d nodeN.example.com
# файлы: /etc/letsencrypt/live/nodeN.example.com/{fullchain.pem,privkey.pem}
```

Затем vhost:

```nginx
server {
    listen 80;
    server_name nodeN.example.com;
    location /.well-known/acme-challenge/ { root /var/www/html; }
    location / { return 301 https://$host$request_uri; }
}

server {
    listen 443 ssl;
    http2 on;
    server_name nodeN.example.com;

    ssl_certificate     /etc/letsencrypt/live/nodeN.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/nodeN.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:9335;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;

        # WebSocket для P2P: /ws upgrade
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 3600s;
    }
}
```

`map $http_upgrade $connection_upgrade { default upgrade; '' close; }` — в `http {}`.

```bash
openresty -t && systemctl reload openresty
```

Если сертификата нет, а vhost уже слушает 443 — клиент получает ровно `alert 40`:
TLS-хендшейк начинается, но сертификат не предъявляется.

## 4. Что должно быть после починки

- `https://nodeN.example.com/life` → 200 и JSON `{alive:true, fresh:true, chainValid:true, blocks:…}`;
- `https://nodeN.example.com/info` → 200;
- `wss://nodeN.example.com/ws` принимает upgrade (в логах ноды `[ws] подключены к …`);
- нода видна в `/ws/status` у соседей и может быть добавлена в мониторинг
  (`/network/nodes`) владельцем сети или через `monitor-targets.json`.

## 5. Частые грабли

- **Сертификат на другой домен.** `ssl_certificate` указывает на `example.com`, а запрос
  идёт на `nodeN.example.com` → handshake failure. Проверяйте `openssl s_client -servername`.
- **DNS ещё не разошёлся.** LE не выпустит сертификат, пока A-запись не указывает на хост.
- **Порт 80 закрыт фаерволом.** `--webroot`/`--standalone` не пройдут; откройте 80 и 443.
- **Прокси без WebSocket-заголовков.** `/life` работает, P2P молчит: в логах ноды нет `[ws] подключены`.
- **Два IP в A-записи, живой только один.** Клиенты попадают на мёртвый адрес через раз;
  для ноды лучше один стабильный IP.

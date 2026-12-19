#!/usr/bin/env node
// External VPN check: run on a client host outside the VPN server.
// Usage: sudo VPN_EXIT_IP=203.0.113.10 node tools/vpn-external-test.mjs /path/to/client.conf
// Requires: Linux, root (to create a temporary WireGuard interface), wg, ip, ping, curl.
// It routes only test targets through the tunnel and removes the interface in finally.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

const CONFIG_PATH = process.argv[2];
const IFACE = process.env.VPN_TEST_IFACE || 'vpncheck';
const PING_TARGET = process.env.VPN_TEST_TARGET || '1.1.1.1';
const TEST_DOMAINS = (process.env.VPN_TEST_DOMAINS || 'example.com,cloudflare.com')
  .split(',').map((item) => item.trim()).filter(Boolean);
const DNS_TIMEOUT_MS = Number(process.env.VPN_DNS_TIMEOUT_MS || 6000);
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

function fail(message) {
  throw new Error(message);
}

function parseConfig(text) {
  const sections = {};
  let current = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      current = sections[sec[1]] = {};
      continue;
    }
    const match = /^([^=]+?)\s*=\s*(.+)$/.exec(line);
    if (match && current) current[match[1].trim()] = match[2].trim();
  }
  const iface = sections.Interface || {};
  const peer = sections.Peer || {};
  for (const key of ['PrivateKey', 'Address', 'DNS']) {
    if (!iface[key]) fail(`config_missing_interface_${key}`);
  }
  for (const key of ['PublicKey', 'PresharedKey', 'Endpoint', 'AllowedIPs']) {
    if (!peer[key]) fail(`config_missing_peer_${key}`);
  }
  const dnsServers = iface.DNS.split(/[,\s]+/).map((item) => item.trim()).filter(Boolean);
  if (!dnsServers.length || dnsServers.some((ip) => !IPV4_RE.test(ip))) {
    fail('config_dns_ipv4_required');
  }
  return { iface, peer, dnsServers: [...new Set(dnsServers)] };
}

function buildDnsQuery(domain) {
  const id = crypto.randomInt(0, 65536);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0100, 2); // recursion desired
  header.writeUInt16BE(1, 4); // one question
  const labels = [];
  for (const label of domain.split('.').filter(Boolean)) {
    const bytes = Buffer.from(label, 'ascii');
    labels.push(Buffer.from([bytes.length]), bytes);
  }
  labels.push(Buffer.from([0, 0, 1, 0, 1])); // root, QTYPE=A, QCLASS=IN
  return { id, packet: Buffer.concat([header, ...labels]) };
}

function skipDnsName(buf, offset) {
  let pos = offset;
  let guard = 0;
  while (guard < 128) {
    guard += 1;
    if (pos >= buf.length) fail('dns_name_truncated');
    const len = buf[pos];
    if (len === 0) return pos + 1;
    if ((len & 0xc0) === 0xc0) return pos + 2;
    pos += 1 + len;
  }
  return fail('dns_name_loop');
}

function parseDnsResponse(buf, expectedId) {
  if (buf.length < 12) fail('dns_response_short');
  const id = buf.readUInt16BE(0);
  if (id !== expectedId) fail('dns_id_mismatch');
  const flags = buf.readUInt16BE(2);
  const rcode = flags & 0x0f;
  const qdcount = buf.readUInt16BE(4);
  const ancount = buf.readUInt16BE(6);
  let offset = 12;
  for (let i = 0; i < qdcount; i += 1) {
    offset = skipDnsName(buf, offset);
    if (offset + 4 > buf.length) fail('dns_question_truncated');
    offset += 4;
  }
  const ips = [];
  for (let i = 0; i < ancount; i += 1) {
    offset = skipDnsName(buf, offset);
    if (offset + 10 > buf.length) break;
    const type = buf.readUInt16BE(offset);
    const cls = buf.readUInt16BE(offset + 2);
    const rdlen = buf.readUInt16BE(offset + 8);
    offset += 10;
    if (offset + rdlen > buf.length) break;
    if (type === 1 && cls === 1 && rdlen === 4) {
      ips.push([...buf.subarray(offset, offset + 4)].join('.'));
    }
    offset += rdlen;
  }
  return { id, rcode, ips };
}

function resolveDns(server, domain, timeoutMs = DNS_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const { id, packet } = buildDnsQuery(domain);
    const socket = dgram.createSocket('udp4');
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch {}
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`dns_timeout:${server}:${domain}`)), timeoutMs);
    socket.on('error', (error) => finish(new Error(`dns_socket:${server}:${error.message}`)));
    socket.on('message', (msg, rinfo) => {
      if (rinfo.address !== server) return;
      try {
        const parsed = parseDnsResponse(msg, id);
        if (parsed.rcode !== 0) return finish(new Error(`dns_rcode_${parsed.rcode}:${server}:${domain}`));
        if (!parsed.ips.length) return finish(new Error(`dns_no_a_record:${server}:${domain}`));
        return finish(null, { server, domain, ips: parsed.ips });
      } catch (error) {
        return finish(error);
      }
    });
    socket.send(packet, 53, server, (error) => {
      if (error) finish(new Error(`dns_send:${server}:${error.message}`));
    });
  });
}

function routeTarget(ip) {
  return execFileSync('ip', ['-o', 'route', 'get', ip], { encoding: 'utf8' }).trim();
}

function routeViaIface(ip) {
  return routeTarget(ip).split(/\s+/).includes(IFACE);
}

function wgTransfer() {
  const lines = execFileSync('wg', ['show', IFACE, 'transfer'], { encoding: 'utf8' })
    .trim().split('\n').filter(Boolean);
  let rx = 0;
  let tx = 0;
  for (const line of lines) {
    const parts = line.split(/\s+/);
    rx += Number(parts[1]) || 0;
    tx += Number(parts[2]) || 0;
  }
  return { rx, tx };
}

async function main() {
  if (!CONFIG_PATH) fail('usage: node tools/vpn-external-test.mjs /path/to/client.conf');
  if (process.platform !== 'linux') fail('linux_required');
  if (process.getuid && process.getuid() !== 0) fail('root_required');
  for (const bin of ['wg', 'ip', 'ping', 'curl']) {
    if (spawnSync(bin, ['--version'], { stdio: 'ignore' }).error) fail(`missing_binary:${bin}`);
  }
  if (spawnSync('ip', ['link', 'show', IFACE], { stdio: 'ignore' }).status === 0) {
    fail(`interface_exists:${IFACE}`);
  }

  const parsed = parseConfig(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const { iface, peer, dnsServers } = parsed;
  const targets = [...new Set([...dnsServers, PING_TARGET])];
  const endpointHost = peer.Endpoint.startsWith('[')
    ? peer.Endpoint.slice(1, peer.Endpoint.indexOf(']'))
    : peer.Endpoint.slice(0, peer.Endpoint.lastIndexOf(':'));
  const expectedExitIp = process.env.VPN_EXIT_IP || (IPV4_RE.test(endpointHost) ? endpointHost : null);
  if (!expectedExitIp) fail('VPN_EXIT_IP_required_for_hostname_endpoint');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agt-wg-external-'));
  fs.chmodSync(dir, 0o700);
  const privFile = path.join(dir, 'client.key');
  const pskFile = path.join(dir, 'client.psk');
  fs.writeFileSync(privFile, `${iface.PrivateKey}\n`, { mode: 0o600 });
  fs.writeFileSync(pskFile, `${peer.PresharedKey}\n`, { mode: 0o600 });
  let created = false;
  try {
    execFileSync('ip', ['link', 'add', IFACE, 'type', 'wireguard']);
    created = true;
    execFileSync('wg', [
      'set', IFACE,
      'private-key', privFile,
      'peer', peer.PublicKey,
      'preshared-key', pskFile,
      'endpoint', peer.Endpoint,
      'allowed-ips', targets.map((ip) => `${ip}/32`).join(','),
      'persistent-keepalive', '25',
    ]);
    execFileSync('ip', ['addr', 'add', iface.Address, 'dev', IFACE]);
    execFileSync('ip', ['link', 'set', IFACE, 'up']);
    for (const target of targets) execFileSync('ip', ['route', 'add', `${target}/32`, 'dev', IFACE]);

    for (const target of targets) {
      if (!routeViaIface(target)) fail(`route_not_via_tunnel:${target}`);
    }

    const ping = spawnSync('ping', ['-c', '3', '-W', '3', PING_TARGET], { encoding: 'utf8' });
    if (ping.status !== 0) fail('ping_failed');
    const trace = execFileSync('curl', ['-sS', '--max-time', '12', `https://${PING_TARGET}/cdn-cgi/trace`], { encoding: 'utf8' });
    const exitIp = (/^ip=(.+)$/m.exec(trace) || [])[1]?.trim() || null;
    const colo = (/^colo=(.+)$/m.exec(trace) || [])[1]?.trim() || null;
    if (exitIp !== expectedExitIp) fail(`exit_ip_mismatch:${exitIp || 'none'}`);
    const httpsStatus = execFileSync('curl', [
      '-sS', '--max-time', '12', '-o', '/dev/null', '-w', '%{http_code}', `https://${PING_TARGET}/`,
    ], { encoding: 'utf8' }).trim();
    if (!httpsStatus || httpsStatus === '000') fail('https_failed');

    const beforeDns = wgTransfer();
    const dns = [];
    for (const server of dnsServers) {
      if (!routeViaIface(server)) fail(`dns_not_via_tunnel:${server}`);
      const domains = [];
      for (const domain of TEST_DOMAINS) {
        const result = await resolveDns(server, domain);
        domains.push({ domain, ok: true, ips: result.ips });
      }
      dns.push({ server, routeViaTunnel: true, domains });
    }
    const afterDns = wgTransfer();
    if (afterDns.rx <= beforeDns.rx || afterDns.tx <= beforeDns.tx) fail('dns_did_not_use_tunnel');

    const handshakes = execFileSync('wg', ['show', IFACE, 'latest-handshakes'], { encoding: 'utf8' })
      .trim().split('\n').filter(Boolean).map((line) => Number(line.split(/\s+/)[1]) || 0);
    const handshakeSeen = handshakes.some((value) => value > 0);
    if (!handshakeSeen) fail('no_handshake');
    const total = wgTransfer();
    if (!(total.rx > 0 && total.tx > 0)) fail('no_traffic');

    console.log(JSON.stringify({
      ok: true,
      iface: IFACE,
      endpoint: peer.Endpoint,
      clientAddress: iface.Address,
      handshakeSeen,
      pingPassed: true,
      pingSummary: (ping.stdout || '').trim().split('\n').slice(-2),
      httpsStatus,
      exitIp,
      colo,
      expectedExitIp,
      exitViaVpnServer: exitIp === expectedExitIp,
      dnsServers,
      dns,
      dnsAllOk: dns.every((entry) => entry.routeViaTunnel && entry.domains.every((domain) => domain.ok && domain.ips.length > 0)),
      dnsUsedTunnelBytes: { rx: afterDns.rx - beforeDns.rx, tx: afterDns.tx - beforeDns.tx },
      transferBytes: { rx: total.rx, tx: total.tx },
    }, null, 2));
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    if (created) {
      try { execFileSync('ip', ['link', 'del', IFACE]); } catch {}
    }
  }
}

main().catch((error) => {
  console.error('EXTERNAL_VPN_TEST_FAILED:', error.message);
  process.exit(1);
});

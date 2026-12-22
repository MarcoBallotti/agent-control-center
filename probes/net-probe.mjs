// Prova di rete tra i due computer reali (primo traguardo del calendario): scambio di un messaggio su TLS.
// Non usa dipendenze: gira con il solo Node, anche prima di installare l'app.
//
//   Sul Mac (ascolta):       node probes/net-probe.mjs host [porta]
//   Su Windows (si collega): node probes/net-probe.mjs client <indirizzo> <porta> <impronta>
//
// Provatela sulla rete di casa e poi con l'hotspot del telefono: su molte reti pubbliche i dispositivi non si vedono.
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';

const [mode, a, b, c] = process.argv.slice(2);
const norm = (fp) => fp.replace(/[^0-9a-fA-F]/g, '').toLowerCase();

if (mode === 'host') {
  const port = Number(a) || 47800;
  const dir = mkdtempSync(join(tmpdir(), 'cca-net-'));
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  // Certificato usa e getta: serve solo a questa prova (l'app genera il proprio senza openssl).
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=cca-prova'], { stdio: 'ignore' });
  if (!existsSync(cert)) throw new Error('openssl non ha prodotto il certificato');
  const fingerprint = norm(new X509Certificate(readFileSync(cert)).fingerprint256);
  const server = tls.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (socket) => {
    console.log(`\nConnessione da ${socket.remoteAddress}`);
    socket.setEncoding('utf8');
    socket.on('data', (d) => {
      console.log(`Ricevuto: ${d.trim()}`);
      socket.write(`ricevuto alle ${new Date().toLocaleTimeString()} — ${d.trim()}\n`);
    });
    socket.on('error', () => {});
  });
  server.listen(port, '0.0.0.0', () => {
    const addrs = Object.values(networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
    console.log(`In ascolto sulla porta ${port}. macOS può chiedere di consentire le connessioni in entrata: accettate.`);
    console.log('\nSu Windows eseguite uno di questi comandi:');
    for (const addr of addrs) console.log(`  node probes/net-probe.mjs client ${addr} ${port} ${fingerprint}`);
    console.log('\nCtrl+C per terminare.');
  });
} else if (mode === 'client' && a && b && c) {
  const t0 = Date.now();
  const socket = tls.connect({ host: a, port: Number(b), rejectUnauthorized: false, timeout: 8000 }, () => {
    const actual = norm(socket.getPeerCertificate().fingerprint256 ?? '');
    if (actual !== norm(c)) {
      console.error('ERRORE: l\'impronta del certificato non corrisponde. Connessione rifiutata.');
      socket.destroy();
      process.exit(2);
    }
    console.log(`Connesso in ${Date.now() - t0} ms, impronta verificata (${socket.getProtocol()}).`);
    socket.write(`ciao da ${process.platform}\n`);
  });
  socket.setEncoding('utf8');
  socket.on('data', (d) => {
    console.log(`Risposta: ${d.trim()}`);
    console.log('ESITO: i due computer si scambiano messaggi su TLS.');
    socket.end();
  });
  socket.on('timeout', () => { console.error('ERRORE: nessuna risposta. La rete impedisce ai dispositivi di vedersi, oppure il firewall del Mac blocca la porta.'); socket.destroy(); process.exit(1); });
  socket.on('error', (e) => { console.error(`ERRORE: ${e.message}`); process.exit(1); });
} else {
  console.log('Uso:\n  node probes/net-probe.mjs host [porta]\n  node probes/net-probe.mjs client <indirizzo> <porta> <impronta>');
  process.exit(64);
}

import express from 'express';
import cors from 'cors';
import QRCode from 'qrcode';
import pino from 'pino';
import makeWASocket, {
    Browsers, DisconnectReason, fetchLatestWaWebVersion, jidNormalizedUser,
    normalizeMessageContent, useMultiFileAuthState
} from '@whiskeysockets/baileys';

const app = express();
app.use(cors());
app.use(express.json({ limit: '50kb' }));

const carpetaSesion = process.env.WA_AUTH_DIR || 'baileys_auth_info';
const logger = pino({ level: 'silent' });
const mensajesPendientes = [];
const idsProcesados = new Set();

let estadoWhatsapp = 'iniciando';
let qrActual = '';
let socketActivo = null;
let versionWeb = null;
let guardadoPendiente = Promise.resolve();
let reintento = null;
let fallos = 0;
let rechazos405 = 0;
let ultimoCodigo = null;
let proximoIntento = null;

async function obtenerVersion() {
    if (versionWeb && Date.now() < versionWeb.vence) return versionWeb.version;

    // El propio helper devuelve la versión incluida en Baileys si vence el plazo.
    const plazo = rechazos405 > 0 ? 10000 : 3500;
    const resultado = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(plazo) });
    if (resultado.isLatest) {
        versionWeb = { version: resultado.version, vence: Date.now() + 3600000 };
    }
    const version = resultado.isLatest ? resultado.version : (versionWeb?.version || resultado.version);
    const origen = resultado.isLatest ? 'WhatsApp Web' : (versionWeb ? 'caché local' : 'incluida en Baileys');
    console.log('Versión del protocolo %s (%s).', version.join('.'), origen);
    return version;
}

const cierresDefinitivos = new Map([
    [DisconnectReason.loggedOut, 'Sesión desvinculada. Para generar otro QR, use una carpeta nueva en WA_AUTH_DIR y reinicie.'],
    [DisconnectReason.connectionReplaced, 'Otra conexión reemplazó esta sesión. Revise cuál instancia debe usarla.'],
    [DisconnectReason.forbidden, 'WhatsApp denegó el acceso. Revise la cuenta antes de reconectar.'],
    [DisconnectReason.multideviceMismatch, 'La configuración de dispositivos vinculados es incompatible. Revise la vinculación.'],
    [DisconnectReason.badSession, 'Revise el estado y los permisos de la carpeta de sesión antes de reiniciar.']
]);

function programarReconexion(codigo) {
    if (reintento) return;
    estadoWhatsapp = 'desconectado';
    qrActual = '';
    ultimoCodigo = codigo;
    if (cierresDefinitivos.has(codigo)) {
        console.warn('WhatsApp cerró la conexión (%s). %s', codigo, cierresDefinitivos.get(codigo));
        return;
    }

    fallos++;
    let espera = Math.min(60000, 2000 * 2 ** Math.min(fallos - 1, 5));
    if (codigo === 405) {
        versionWeb = null;
        rechazos405++;
        // Volver a consultar la revisión en cada intento. Si persiste, dar tiempo al servicio.
        if (rechazos405 >= 3) espera = 15 * 60 * 1000;
    } else {
        rechazos405 = 0;
    }
    if (codigo === DisconnectReason.restartRequired && fallos === 1) espera = 250;

    proximoIntento = new Date(Date.now() + espera).toISOString();
    console.warn('WhatsApp desconectado (%s). Próximo intento en %s s.', codigo ?? 'sin código', espera / 1000);
    reintento = setTimeout(() => {
        reintento = null;
        proximoIntento = null;
        iniciarConexion();
    }, espera);
}

function recordarId(id) {
    idsProcesados.add(id);
    if (idsProcesados.size > 500) idsProcesados.delete(idsProcesados.values().next().value);
}

function textoDe(contenido) {
    const m = normalizeMessageContent(contenido);
    if (!m) return '';
    if (m.conversation || m.extendedTextMessage?.text) return m.conversation || m.extendedTextMessage.text;
    if (m.imageMessage) return m.imageMessage.caption || '📷 [Imagen enviada]';
    if (m.videoMessage) return m.videoMessage.caption || '🎥 [Video]';
    if (m.audioMessage) return '🎵 [Nota de voz]';
    if (m.documentMessage) return '📄 [Documento]';
    if (m.stickerMessage) return '💟 [Sticker]';
    return '';
}

async function contactoDelMensaje(key, socket) {
    const jid = jidNormalizedUser(key.remoteJid);
    if (jid.endsWith('@s.whatsapp.net')) return jid.split('@')[0];
    if (!jid.endsWith('@lid')) return null;
    let alterno = jidNormalizedUser(key.remoteJidAlt);
    if (!alterno.endsWith('@s.whatsapp.net')) {
        alterno = jidNormalizedUser(await socket.signalRepository.lidMapping.getPNForLID(jid).catch(() => null));
    }
    // Si WhatsApp oculta el número, el identificador completo permite responder en el mismo chat.
    return alterno.endsWith('@s.whatsapp.net') ? alterno.split('@')[0] : jid;
}

async function recibirMensajes(socket, { messages, type }) {
    if (type !== 'notify') return;
    for (const msg of messages) {
        const id = msg.key?.id;
        if (!id || !msg.key.remoteJid || !msg.message || idsProcesados.has(id)) continue;
        const mensaje = textoDe(msg.message);
        if (!mensaje) continue;
        const telefono = await contactoDelMensaje(msg.key, socket);
        if (!telefono || idsProcesados.has(id)) continue;
        recordarId(id);
        mensajesPendientes.push({
            id_wa: id, telefono, nombre: msg.key.fromMe ? 'Yo (App)' : (msg.pushName || telefono),
            mensaje, tipo: msg.key.fromMe ? 'enviado' : 'recibido'
        });
    }
}

async function iniciarConexion() {
    try {
        // Terminar cualquier escritura del enlace anterior antes de releer credenciales (p. ej. tras 515).
        await guardadoPendiente;
        const [{ state, saveCreds }, version] = await Promise.all([
            useMultiFileAuthState(carpetaSesion), obtenerVersion()
        ]);
        const socket = makeWASocket({
            auth: state, version, browser: Browsers.macOS('Chrome'), logger,
            syncFullHistory: false, emitOwnEvents: false
        });
        socketActivo = socket;
        let generacionQr = 0;

        socket.ev.on('creds.update', () => {
            if (socketActivo !== socket) return;
            guardadoPendiente = guardadoPendiente.then(saveCreds).catch(error => {
                console.error('No se pudo guardar la sesión:', error.message);
            });
        });

        socket.ev.on('connection.update', async ({ connection, lastDisconnect, qr, isNewLogin }) => {
            if (socketActivo !== socket) return;
            if (connection === 'close') {
                socketActivo = null;
                const error = lastDisconnect?.error;
                if (error?.message) console.warn('Detalle del cierre:', error.message);
                programarReconexion(error?.output?.statusCode ?? null);
            } else if (connection === 'open') {
                generacionQr++;
                estadoWhatsapp = 'conectado';
                qrActual = '';
                fallos = rechazos405 = 0;
                ultimoCodigo = null;
                console.log('WhatsApp conectado.');
            } else if (isNewLogin) {
                fallos = rechazos405 = 0;
                generacionQr++;
                qrActual = '';
                estadoWhatsapp = 'iniciando';
            } else if (qr) {
                const turno = ++generacionQr;
                try {
                    const imagen = await QRCode.toDataURL(qr, { errorCorrectionLevel: 'L', margin: 4, scale: 6 });
                    if (socketActivo !== socket || turno !== generacionQr) return;
                    qrActual = imagen;
                    estadoWhatsapp = 'esperando_qr';
                    console.log('QR listo para escanear.');
                } catch (error) {
                    console.error('No se pudo convertir el QR:', error.message);
                }
            }
        });

        socket.ev.on('messages.upsert', lote => {
            recibirMensajes(socket, lote).catch(error => console.error('Error al leer mensajes:', error.message));
        });
    } catch (error) {
        console.error('No se pudo iniciar WhatsApp:', error.message);
        programarReconexion(null);
    }
}

app.get('/', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({
        api: 'online', whatsapp: estadoWhatsapp, qr: qrActual, pendientes: mensajesPendientes.length,
        ultimoCodigo, proximoIntento
    });
});

app.get('/recibir-nuevos', (_req, res) => {
    res.set('Cache-Control', 'no-store').json(mensajesPendientes.splice(0));
});

app.post('/enviar', async (req, res) => {
    const { numero, mensaje } = req.body || {};
    if (!numero || typeof mensaje !== 'string' || !mensaje.trim()) {
        return res.status(400).json({ status: 'error', message: 'Número o mensaje inválido.' });
    }
    const socket = socketActivo;
    if (!socket || estadoWhatsapp !== 'conectado') {
        return res.status(503).json({ status: 'error', message: 'El servidor no está conectado a WhatsApp.' });
    }

    try {
        const entrada = String(numero).trim();
        let jid = entrada;
        if (!/^\d+@lid$/.test(entrada)) {
            const digitos = entrada.replace(/\D/g, '');
            if (!digitos || (entrada.includes('@') && !/^\d+@s\.whatsapp\.net$/.test(entrada))) {
                return res.status(400).json({ status: 'error', message: 'Número inválido.' });
            }
            const principal = digitos.length === 10 ? '52' + digitos : digitos;
            const candidatos = [principal];
            if (/^52\d{10}$/.test(principal)) candidatos.push('521' + principal.slice(2));
            else if (/^521\d{10}$/.test(principal)) candidatos.push('52' + principal.slice(3));
            const resultados = (await socket.onWhatsApp(...candidatos)) || [];
            const reconocido = resultados.find(r => r.exists)?.jid;
            const numeroOriginal = digitos.length === 10 ? '521' + digitos : digitos;
            jid = reconocido || numeroOriginal + '@s.whatsapp.net';
        }
        const enviado = await socket.sendMessage(jid, { text: mensaje.trim() });
        if (enviado?.key?.id) recordarId(enviado.key.id);
        return res.json({ status: 'ok', jid });
    } catch (error) {
        console.error('Falló el envío:', error.message);
        return res.status(500).json({ status: 'error', message: error.message || 'Fallo interno al enviar.' });
    }
});

const puerto = Number(process.env.PORT || 10000);
app.listen(puerto, '0.0.0.0', () => {
    console.log('API de WhatsApp escuchando en el puerto %s.', puerto);
    iniciarConexion();
});

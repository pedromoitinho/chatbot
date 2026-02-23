import pkg from 'whatsapp-web.js';
const { Client, LocalAuth } = pkg;
import qrcode from 'qrcode-terminal';
import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import os from 'os';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let db: any;

async function initDB() {
    db = await open({ filename: './database.sqlite', driver: sqlite3.Database });
    await db.exec(`
        CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT);
        CREATE TABLE IF NOT EXISTS agenda (data TEXT, hora TEXT, cliente TEXT, UNIQUE(data, hora));
    `);
    try {
        await db.exec(`ALTER TABLE agenda ADD COLUMN cliente TEXT`);
    } catch (e) {
        // Column already exists
    }
    try {
        await db.exec(`ALTER TABLE agenda ADD COLUMN nome_cliente TEXT`);
    } catch (e) { }
    try {
        await db.exec(`ALTER TABLE agenda ADD COLUMN cpf_cliente TEXT`);
    } catch (e) { }
    const conf = await db.get(`SELECT * FROM config WHERE chave = 'abertura'`);
    if (!conf) {
        await db.run(`INSERT INTO config (chave, valor) VALUES ('abertura', '8'), ('fechamento', '18')`);
    }
    const grupoConf = await db.get(`SELECT * FROM config WHERE chave = 'grupo_id'`);
    if (grupoConf) {
        GRUPO_ID = grupoConf.valor;
    }
}

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/config', async (req, res) => {
    const abertura = await db.get(`SELECT valor FROM config WHERE chave = 'abertura'`);
    const fechamento = await db.get(`SELECT valor FROM config WHERE chave = 'fechamento'`);
    res.json({ abertura: abertura.valor, fechamento: fechamento.valor });
});

app.post('/api/config', async (req, res) => {
    await db.run(`UPDATE config SET valor = ? WHERE chave = 'abertura'`, [req.body.abertura]);
    await db.run(`UPDATE config SET valor = ? WHERE chave = 'fechamento'`, [req.body.fechamento]);
    res.json({ success: true });
});

app.get('/api/agenda', async (req, res) => {
    const rows = await db.all(`SELECT * FROM agenda ORDER BY data, hora`);
    const agendaMap: Record<string, any[]> = {};
    rows.forEach((row: any) => {
        if (!agendaMap[row.data]) agendaMap[row.data] = [];
        agendaMap[row.data].push({ hora: row.hora, cliente: row.cliente, nome_cliente: row.nome_cliente, cpf_cliente: row.cpf_cliente });
    });
    res.json(agendaMap);
});

app.post('/api/agenda', async (req, res) => {
    const { acao, data, hora } = req.body;
    if (acao === 'adicionar') {
        await db.run(`INSERT OR IGNORE INTO agenda (data, hora) VALUES (?, ?)`, [data, hora]);
    } else if (acao === 'remover') {
        await db.run(`DELETE FROM agenda WHERE data = ? AND hora = ?`, [data, hora]);
    }
    res.json({ success: true });
});

const userState = new Map<string, string>();
const agendamentosTemporarios = new Map<string, string>();
const userCooldown = new Map<string, { time: number, warned: boolean }>();
const avaliacaoCooldown = new Map<string, number>();
const atendimentoCooldown = new Map<string, number>();
const userLastActivity = new Map<string, number>();
let GRUPO_ID = '';

async function obterHorariosDisponiveis(dataConsulta: string): Promise<string[]> {
    const abertura = parseInt((await db.get(`SELECT valor FROM config WHERE chave = 'abertura'`)).valor);
    const fechamento = parseInt((await db.get(`SELECT valor FROM config WHERE chave = 'fechamento'`)).valor);
    const rows = await db.all(`SELECT hora FROM agenda WHERE data = ?`, [dataConsulta]);

    const ocupadosMinutos = rows.map((r: any) => {
        const [h, m] = r.hora.split(':').map(Number);
        return h * 60 + m;
    });

    const disponiveis: string[] = [];
    const duracaoConsulta = 60;

    const agora = new Date();
    const dataAtualStr = `${String(agora.getDate()).padStart(2, '0')}/${String(agora.getMonth() + 1).padStart(2, '0')}/${agora.getFullYear()}`;
    const horaAtualMinutos = agora.getHours() * 60 + agora.getMinutes();

    for (let i = abertura; i < fechamento; i++) {
        const horaMinutos = i * 60;

        if (dataConsulta === dataAtualStr && horaMinutos <= horaAtualMinutos) {
            continue;
        }

        let conflito = false;
        for (const ocupado of ocupadosMinutos) {
            const ocupadoFim = ocupado + duracaoConsulta;
            const slotFim = horaMinutos + duracaoConsulta;

            if (horaMinutos < ocupadoFim && slotFim > ocupado) {
                conflito = true;
                break;
            }
        }

        if (!conflito) {
            const horaStr = `${i.toString().padStart(2, '0')}:00`;
            disponiveis.push(horaStr);
        }
    }
    return disponiveis;
}

const diasSemana = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];

async function obterProximosDiasDisponiveis(): Promise<{ data: string, diaSemana: string }[]> {
    const dias: { data: string, diaSemana: string }[] = [];
    let dataObj = new Date();
    let diasVerificados = 0;

    while (dias.length < 5 && diasVerificados < 15) {
        const novaDataStr = `${String(dataObj.getDate()).padStart(2, '0')}/${String(dataObj.getMonth() + 1).padStart(2, '0')}/${dataObj.getFullYear()}`;

        const horarios = await obterHorariosDisponiveis(novaDataStr);
        if (horarios.length > 0) {
            dias.push({ data: novaDataStr, diaSemana: diasSemana[dataObj.getDay()] });
        }

        dataObj.setDate(dataObj.getDate() + 1);
        diasVerificados++;
    }
    return dias;
}

const client = new Client({
    authStrategy: new LocalAuth(),
    puppeteer: {
        executablePath: os.platform() === 'win32'
            ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
            : undefined
    }
});

client.on('qr', (qr) => qrcode.generate(qr, { small: true }));

client.on('ready', () => {
    console.log('Bot pronto!');
    if (!GRUPO_ID) {
        console.log('Mande a mensagem "!vincular" no grupo do WhatsApp para configurar as notificações.');
    } else {
        console.log(`Grupo vinculado carregado: ${GRUPO_ID}`);
    }
});

const botStartTime = Math.floor(Date.now() / 1000);

client.on('message_create', async msg => {
    if (msg.timestamp < botStartTime) return;

    if (msg.body === '!vincular') {
        const chatId = msg.fromMe ? msg.to : msg.from;
        if (chatId.endsWith('@g.us')) {
            GRUPO_ID = chatId;
            await db.run(`INSERT OR REPLACE INTO config (chave, valor) VALUES ('grupo_id', ?)`, [GRUPO_ID]);
            await client.sendMessage(chatId, "✅ Grupo vinculado!", { sendSeen: false });
            console.log(`Grupo vinculado: ${GRUPO_ID}`);
        }
        return;
    }

    if (msg.body === '!encerrar' && (msg.from === GRUPO_ID || msg.to === GRUPO_ID)) {
        if (msg.hasQuotedMsg) {
            const quotedMsg = await msg.getQuotedMessage();
            const urlMatch = quotedMsg.body.match(/wa\.me\/(\d+)/);
            if (urlMatch) {
                const clientId = `${urlMatch[1]}@c.us`;
                userState.delete(clientId);
                userCooldown.delete(clientId);
                await client.sendMessage(GRUPO_ID, "✅ Atendimento encerrado com sucesso.", { sendSeen: false });
                await client.sendMessage(clientId, "O atendimento foi encerrado. Digite algo para ver o menu novamente.", { sendSeen: false });
            }
        }
        return;
    }

    if (msg.fromMe) return;

    const contact = await msg.getContact();
    const contactName = contact.name || contact.pushname || msg.from.split('@')[0];

    const now = Date.now();
    const lastActivity = userLastActivity.get(msg.from) || now;
    userLastActivity.set(msg.from, now);

    let state = userState.get(msg.from) || 'MENU';

    // Se passou mais de 5 minutos (300000 ms) e não estava no MENU, reseta o estado
    if (now - lastActivity > 5 * 60 * 1000 && state !== 'MENU') {
        userState.delete(msg.from);
        agendamentosTemporarios.delete(msg.from);
        state = 'MENU';
        await client.sendMessage(msg.from, "Seu atendimento/agendamento foi encerrado por inatividade. Digite algo para ver o menu novamente.", { sendSeen: false });
        return;
    }

    if (state === 'ATENDIMENTO') return;

    if (state === 'AVALIACAO') {
        const nota = parseInt(msg.body.trim());
        if (isNaN(nota) || nota < 0 || nota > 10) {
            await client.sendMessage(msg.from, "Por favor, digite uma nota válida de 0 a 10.", { sendSeen: false });
            return;
        }
        userState.delete(msg.from);
        avaliacaoCooldown.set(msg.from, Date.now());
        await client.sendMessage(msg.from, "Obrigado pela sua avaliação!", { sendSeen: false });
        if (GRUPO_ID) {
            await client.sendMessage(GRUPO_ID, `⭐ Nova avaliação!\nCliente: ${contactName} (https://wa.me/${msg.from.split('@')[0]})\nNota: ${nota}/10`, { sendSeen: false });
        }
        return;
    }

    if (state === 'MENU') {
        if (msg.body === '1') {
            const now = Date.now();
            const lastAvaliacao = avaliacaoCooldown.get(msg.from) || 0;
            if (now - lastAvaliacao < 10 * 60 * 1000) {
                const minutosRestantes = Math.ceil((10 * 60 * 1000 - (now - lastAvaliacao)) / 60000);
                await client.sendMessage(msg.from, `Você já enviou uma avaliação recentemente. Aguarde ${minutosRestantes} minutos para enviar outra.`, { sendSeen: false });
                return;
            }
            await client.sendMessage(msg.from, "Envie sua nota de avaliação (0 a 10):", { sendSeen: false });
            userState.set(msg.from, 'AVALIACAO');
            userCooldown.delete(msg.from);
        } else if (msg.body === '2') {
            const now = Date.now();
            const lastAtendimento = atendimentoCooldown.get(msg.from) || 0;
            if (now - lastAtendimento < 10 * 60 * 1000) {
                const minutosRestantes = Math.ceil((10 * 60 * 1000 - (now - lastAtendimento)) / 60000);
                await client.sendMessage(msg.from, `Você já solicitou atendimento recentemente. Aguarde ${minutosRestantes} minutos para solicitar novamente.`, { sendSeen: false });
                return;
            }

            const abertura = parseInt((await db.get(`SELECT valor FROM config WHERE chave = 'abertura'`)).valor);
            const fechamento = parseInt((await db.get(`SELECT valor FROM config WHERE chave = 'fechamento'`)).valor);
            const horaAtual = new Date().getHours();

            if (horaAtual >= abertura && horaAtual < fechamento) {
                await client.sendMessage(msg.from, "Aguarde, um atendente assumirá a conversa.", { sendSeen: false });
                userState.set(msg.from, 'ATENDIMENTO');
                atendimentoCooldown.set(msg.from, now);
                if (GRUPO_ID) await client.sendMessage(GRUPO_ID, `🚨 Atendimento solicitado: ${contactName} (https://wa.me/${msg.from.split('@')[0]})`, { sendSeen: false });
                userCooldown.delete(msg.from);
            } else {
                await client.sendMessage(msg.from, `Nosso horário de atendimento é das ${abertura}h às ${fechamento}h. Por favor, retorne durante esse horário.`, { sendSeen: false });
            }
        } else if (msg.body === '3') {
            const clienteId = msg.from.split('@')[0];
            const agora = new Date();
            const dataAtualStr = `${String(agora.getDate()).padStart(2, '0')}/${String(agora.getMonth() + 1).padStart(2, '0')}/${agora.getFullYear()}`;
            const horaAtualStr = `${String(agora.getHours()).padStart(2, '0')}:${String(agora.getMinutes()).padStart(2, '0')}`;

            const consultaFutura = await db.get(`
                SELECT * FROM agenda 
                WHERE cliente = ? 
                AND (
                    substr(data, 7, 4) || '-' || substr(data, 4, 2) || '-' || substr(data, 1, 2) > ?
                    OR (substr(data, 7, 4) || '-' || substr(data, 4, 2) || '-' || substr(data, 1, 2) = ? AND hora > ?)
                )
            `, [clienteId, `${agora.getFullYear()}-${String(agora.getMonth() + 1).padStart(2, '0')}-${String(agora.getDate()).padStart(2, '0')}`, `${agora.getFullYear()}-${String(agora.getMonth() + 1).padStart(2, '0')}-${String(agora.getDate()).padStart(2, '0')}`, horaAtualStr]);

            if (consultaFutura) {
                await client.sendMessage(msg.from, `Você já possui uma consulta agendada para o dia ${consultaFutura.data} às ${consultaFutura.hora}.\n\nDeseja alterar o dia e horário da consulta?\n1 - Sim\n2 - Não`, { sendSeen: false });
                userState.set(msg.from, 'AGENDAMENTO_ALTERAR');
                userCooldown.delete(msg.from);
                return;
            }

            const dias = await obterProximosDiasDisponiveis();
            if (dias.length === 0) {
                await client.sendMessage(msg.from, "Não há dias disponíveis no momento.", { sendSeen: false });
                return;
            }

            let mensagem = "Escolha um dia para a consulta:\n";
            dias.forEach((dia, index) => {
                mensagem += `${index + 1} - ${dia.diaSemana} (${dia.data})\n`;
            });

            agendamentosTemporarios.set(msg.from, JSON.stringify(dias));
            userState.set(msg.from, 'AGENDAMENTO_ESCOLHER_DIA');
            userCooldown.delete(msg.from);
            await client.sendMessage(msg.from, mensagem, { sendSeen: false });
        } else {
            const now = Date.now();
            const cooldown = userCooldown.get(msg.from);

            if (!cooldown || now - cooldown.time > 3 * 60 * 1000) {
                await client.sendMessage(msg.from, "Opção\n1- Avaliar\n2- Atendimento\n3- Marcar Consulta", { sendSeen: false });
                userCooldown.set(msg.from, { time: now, warned: false });
            } else if (!cooldown.warned) {
                await client.sendMessage(msg.from, "Opção inválida.", { sendSeen: false });
                cooldown.warned = true;
                cooldown.time = now;
            }
        }
        return;
    }

    if (state === 'AGENDAMENTO_ALTERAR') {
        if (msg.body === '1') {
            const clienteId = msg.from.split('@')[0];
            const agora = new Date();
            const horaAtualStr = `${String(agora.getHours()).padStart(2, '0')}:${String(agora.getMinutes()).padStart(2, '0')}`;

            await db.run(`
                DELETE FROM agenda 
                WHERE cliente = ? 
                AND (
                    substr(data, 7, 4) || '-' || substr(data, 4, 2) || '-' || substr(data, 1, 2) > ?
                    OR (substr(data, 7, 4) || '-' || substr(data, 4, 2) || '-' || substr(data, 1, 2) = ? AND hora > ?)
                )
            `, [clienteId, `${agora.getFullYear()}-${String(agora.getMonth() + 1).padStart(2, '0')}-${String(agora.getDate()).padStart(2, '0')}`, `${agora.getFullYear()}-${String(agora.getMonth() + 1).padStart(2, '0')}-${String(agora.getDate()).padStart(2, '0')}`, horaAtualStr]);

            const dias = await obterProximosDiasDisponiveis();
            if (dias.length === 0) {
                await client.sendMessage(msg.from, "Não há dias disponíveis no momento.", { sendSeen: false });
                userState.set(msg.from, 'MENU');
                return;
            }

            let mensagem = "Consulta anterior cancelada. Escolha um novo dia para a consulta:\n";
            dias.forEach((dia, index) => {
                mensagem += `${index + 1} - ${dia.diaSemana} (${dia.data})\n`;
            });

            agendamentosTemporarios.set(msg.from, JSON.stringify(dias));
            userState.set(msg.from, 'AGENDAMENTO_ESCOLHER_DIA');
            await client.sendMessage(msg.from, mensagem, { sendSeen: false });
        } else if (msg.body === '2') {
            await client.sendMessage(msg.from, "Agendamento mantido. Digite algo para voltar ao menu.", { sendSeen: false });
            userState.set(msg.from, 'MENU');
        } else {
            await client.sendMessage(msg.from, "Opção inválida. Digite 1 para Sim ou 2 para Não.", { sendSeen: false });
        }
        return;
    }

    if (state === 'AGENDAMENTO_ESCOLHER_DIA') {
        const diasStr = agendamentosTemporarios.get(msg.from);
        if (!diasStr) {
            userState.set(msg.from, 'MENU');
            return;
        }

        let dias;
        try {
            dias = JSON.parse(diasStr);
        } catch (e) {
            userState.set(msg.from, 'MENU');
            return;
        }

        const escolha = parseInt(msg.body.trim()) - 1;

        if (isNaN(escolha) || escolha < 0 || escolha >= dias.length) {
            await client.sendMessage(msg.from, "Opção inválida. Digite o número correspondente ao dia desejado:", { sendSeen: false });
            return;
        }

        const dataSelecionada = dias[escolha].data;
        const disponiveis = await obterHorariosDisponiveis(dataSelecionada);

        agendamentosTemporarios.set(msg.from, JSON.stringify({ data: dataSelecionada }));
        userState.set(msg.from, 'AGENDAMENTO_HORA');

        await client.sendMessage(msg.from, `Horários disponíveis para ${dias[escolha].diaSemana} (${dataSelecionada}):\n\n${disponiveis.join('\n')}\n\nDigite o horário desejado (ex: 09:00):`, { sendSeen: false });
        return;
    }

    if (state === 'AGENDAMENTO_HORA') {
        const tempStr = agendamentosTemporarios.get(msg.from);
        if (!tempStr) {
            userState.set(msg.from, 'MENU');
            return;
        }

        let temp;
        try {
            temp = JSON.parse(tempStr);
        } catch (e) {
            userState.set(msg.from, 'MENU');
            return;
        }

        const dataSelecionada = temp.data;
        let horaSelecionada = msg.body.trim();

        if (/^\d{1,2}$/.test(horaSelecionada)) {
            horaSelecionada = `${horaSelecionada.padStart(2, '0')}:00`;
        }

        const disponiveis = await obterHorariosDisponiveis(dataSelecionada);

        if (!disponiveis.includes(horaSelecionada)) {
            await client.sendMessage(msg.from, "Horário inválido ou já ocupado. Digite um dos horários listados acima:", { sendSeen: false });
            return;
        }

        temp.hora = horaSelecionada;
        agendamentosTemporarios.set(msg.from, JSON.stringify(temp));
        userState.set(msg.from, 'AGENDAMENTO_NOME');

        await client.sendMessage(msg.from, "Por favor, digite o seu nome completo:", { sendSeen: false });
        return;
    }

    if (state === 'AGENDAMENTO_NOME') {
        const nome = msg.body.trim();
        if (nome.length < 3) {
            await client.sendMessage(msg.from, "Nome muito curto. Por favor, digite o seu nome completo:", { sendSeen: false });
            return;
        }

        const tempStr = agendamentosTemporarios.get(msg.from);
        if (!tempStr) {
            userState.set(msg.from, 'MENU');
            return;
        }
        const temp = JSON.parse(tempStr);
        temp.nome = nome;
        agendamentosTemporarios.set(msg.from, JSON.stringify(temp));
        userState.set(msg.from, 'AGENDAMENTO_CPF');

        await client.sendMessage(msg.from, "Por favor, digite o seu CPF (apenas números ou com pontuação):", { sendSeen: false });
        return;
    }

    if (state === 'AGENDAMENTO_CPF') {
        const cpf = msg.body.trim();
        const cpfDigits = cpf.replace(/\D/g, '');
        if (cpfDigits.length !== 11) {
            await client.sendMessage(msg.from, "CPF inválido. Por favor, digite um CPF válido com 11 dígitos:", { sendSeen: false });
            return;
        }

        const tempStr = agendamentosTemporarios.get(msg.from);
        if (!tempStr) {
            userState.set(msg.from, 'MENU');
            return;
        }
        const temp = JSON.parse(tempStr);
        const { data, hora, nome } = temp;
        const clienteId = msg.from.split('@')[0];

        await db.run(`INSERT INTO agenda (data, hora, cliente, nome_cliente, cpf_cliente) VALUES (?, ?, ?, ?, ?)`, [data, hora, clienteId, nome, cpf]);

        userState.delete(msg.from);
        agendamentosTemporarios.delete(msg.from);

        await client.sendMessage(msg.from, `✅ Consulta confirmada para ${data} às ${hora}.\nNome: ${nome}\nCPF: ${cpf}`, { sendSeen: false });

        if (GRUPO_ID) {
            await client.sendMessage(GRUPO_ID, `📅 Nova consulta agendada!\nCliente: ${contactName} (https://wa.me/${msg.from.split('@')[0]})\nNome informado: ${nome}\nCPF: ${cpf}\nData: ${data}\nHorário: ${hora}`, { sendSeen: false });
        }
        return;
    }
});

initDB().then(() => {
    app.listen(3000, () => console.log('Abra o painel em http://localhost:3000.'));
    client.initialize();
});
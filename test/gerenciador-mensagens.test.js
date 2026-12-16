const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const gerenciador = require('../src/gerenciador-mensagens');
const logger = require('../src/gerenciador-log');

const GRUPO_TESTE = '123456789@g.us';

function verificarDisponibilidade(client, opcoes) {
    return gerenciador.verificarDisponibilidade(client, { grupoId: GRUPO_TESTE, ...opcoes });
}

function criarClienteAtivo() {
    return Object.assign(new EventEmitter(), {
        info: { wid: { _serialized: 'conta-ficticia@c.us' } },
        async getChatById(id) { return { isGroup: true, id: { _serialized: id } }; },
        async getState() { return 'CONNECTED'; },
        async sendMessage() { return { id: { _serialized: 'verificacao' }, ack: 1 }; },
        async destroy() {}
    });
}

test('consulta o ID configurado no ambiente mesmo após o grupo mudar de nome', async t => {
    const anterior = process.env.WHATSAPP_GRUPO_ID;
    t.after(() => {
        if (anterior === undefined) delete process.env.WHATSAPP_GRUPO_ID;
        else process.env.WHATSAPP_GRUPO_ID = anterior;
    });
    const grupoId = '12345-67890@g.us';
    process.env.WHATSAPP_GRUPO_ID = grupoId;
    const client = criarClienteAtivo();
    for (const name of ['Ofertas fictícias', 'Grupo renomeado']) {
        client.getChatById = async id => {
            assert.equal(id, grupoId);
            return { isGroup: true, id: { $1: id }, name };
        };
        const canal = await gerenciador.verificarDisponibilidade(client);
        assert.equal(canal.grupoId, grupoId);
    }
});

test('bloqueia a verificação antes de consultar um ID ausente ou inválido', async t => {
    t.mock.method(logger, 'error', () => {});
    const client = criarClienteAtivo();
    const consultar = t.mock.method(client, 'getChatById');
    const enviar = t.mock.method(client, 'sendMessage');
    for (const grupoId of ['', 'Ofertas', '123@c.us', 'abc@g.us']) {
        await assert.rejects(verificarDisponibilidade(client, { grupoId }), /WHATSAPP_GRUPO_ID/);
    }
    assert.equal(consultar.mock.callCount(), 0);
    assert.equal(enviar.mock.callCount(), 0);
});

test('bloqueia o envio se o grupo não existir, for uma conversa individual ou tiver outro ID', async t => {
    t.mock.method(logger, 'error', () => {});
    const client = criarClienteAtivo();
    const enviar = t.mock.method(client, 'sendMessage');
    for (const chat of [
        undefined,
        { isGroup: false, id: { _serialized: GRUPO_TESTE } },
        { isGroup: true, id: { _serialized: '987654321@g.us' } }
    ]) {
        client.getChatById = async () => chat;
        await assert.rejects(verificarDisponibilidade(client), /grupo de destino/);
    }
    assert.equal(enviar.mock.callCount(), 0);
});

test('verifica conexão, destino e envio confirmado para a própria conta', async t => {
    const client = criarClienteAtivo();
    const enviar = t.mock.method(client, 'sendMessage', async (destino, texto, opcoes) => {
        assert.equal(destino, client.info.wid._serialized);
        assert.match(texto, /Verificação automática/);
        assert.equal(opcoes.waitUntilMsgSent, true);
        return { id: { _serialized: 'verificacao' }, ack: 1 };
    });
    const resultado = await verificarDisponibilidade(client);
    assert.deepEqual(resultado, { client, grupoId: GRUPO_TESTE });
    assert.equal(enviar.mock.callCount(), 1);
    assert.equal(client.listenerCount('message_ack'), 0);
    assert.equal(client.listenerCount('disconnected'), 0);
});

for (const antecipado of [true, false]) {
    test(`aguarda ACK do servidor ${antecipado ? 'recebido antes do retorno' : 'recebido depois do retorno'}`, async () => {
        const client = criarClienteAtivo();
        client.sendMessage = async () => {
            const mensagem = { id: { _serialized: 'verificacao' }, ack: 0 };
            if (antecipado) client.emit('message_ack', mensagem, 1);
            else setImmediate(() => client.emit('message_ack', mensagem, 1));
            return mensagem;
        };
        await verificarDisponibilidade(client);
        assert.equal(client.listenerCount('message_ack'), 0);
    });
}

test('não aceita ACK de outra mensagem como confirmação', async t => {
    const client = criarClienteAtivo();
    client.sendMessage = async () => {
        client.emit('message_ack', { id: { _serialized: 'outra' } }, 1);
        return { id: { _serialized: 'verificacao' }, ack: 0 };
    };
    const log = t.mock.method(logger, 'error', () => {});
    await assert.rejects(verificarDisponibilidade(client, { timeoutMs: 10 }), /sem confirmação/);
    assert.match(log.mock.calls[0].arguments[0], /Erro na verificação.*stack:/);
    assert.equal(client.listenerCount('message_ack'), 0);
});

test('interrompe e registra falhas de estado, consulta, destino, conta e envio', async t => {
    const cenarios = [
        [client => { client.getState = async () => 'UNPAIRED'; }, /não está conectado/],
        [client => { client.getState = async () => { throw new Error('consulta indisponível'); }; }, /consulta indisponível/],
        [client => { client.getChatById = async () => { throw new Error('consulta de destino falhou'); }; }, /consulta de destino falhou/],
        [client => { client.info = {}; }, /Conta conectada indisponível/],
        [client => { client.sendMessage = async () => { throw new Error('envio recusado'); }; }, /envio recusado/],
        [client => { client.sendMessage = async () => undefined; }, /não retornou/],
        [client => { client.sendMessage = async () => ({ id: { _serialized: 'verificacao' }, ack: -1 }); }, /recusou/],
        [client => { client.getState = async () => { client.emit('disconnected', 'rede'); return 'CONNECTED'; }; }, /desconectado/]
    ];
    const log = t.mock.method(logger, 'error', () => {});
    for (const [preparar, erro] of cenarios) {
        const client = criarClienteAtivo();
        preparar(client);
        await assert.rejects(verificarDisponibilidade(client), erro);
        assert.equal(client.listenerCount('message_ack'), 0);
        assert.equal(client.listenerCount('disconnected'), 0);
    }
    assert.equal(log.mock.callCount(), cenarios.length);
});

test('consulta travada expira sem enviar mensagem ao terminar atrasada', async () => {
    const client = criarClienteAtivo();
    let liberar;
    let envios = 0;
    client.getState = () => new Promise(resolve => { liberar = resolve; });
    client.sendMessage = async () => { envios += 1; };
    await assert.rejects(verificarDisponibilidade(client, { timeoutMs: 10 }), /excedeu/);
    liberar('CONNECTED');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(envios, 0);
    assert.equal(client.listenerCount('message_ack'), 0);
});

test('inicialização aguarda ready e captura rejeição assíncrona, autenticação, desconexão e timeout', async t => {
    t.mock.method(logger, 'error', () => {});
    const pronto = criarClienteAtivo();
    pronto.initialize = async () => { pronto.emit('ready'); };
    assert.equal(await gerenciador.inicializaGerenciador({ criarCliente: () => pronto }), pronto);

    const cenarios = [
        [() => { throw new Error('erro síncrono'); }, /erro síncrono/],
        [async () => { throw new Error('erro assíncrono'); }, /erro assíncrono/],
        [client => client.emit('auth_failure', 'sessão inválida'), /Falha de autenticação/],
        [client => client.emit('disconnected', 'rede'), /desconectado/],
        [() => new Promise(() => {}), /excedeu/]
    ];
    for (const [inicializar, erro] of cenarios) {
        const client = criarClienteAtivo();
        client.initialize = () => inicializar(client);
        const destruir = t.mock.method(client, 'destroy', async () => {});
        await assert.rejects(gerenciador.inicializaGerenciador({
            criarCliente: () => client, timeoutMs: 10
        }), erro);
        assert.equal(destruir.mock.callCount(), 1);
        assert.equal(client.listenerCount('ready'), 0);
    }
});

test('registra falha ao encerrar o WhatsApp', async t => {
    const client = criarClienteAtivo();
    client.destroy = async () => { throw new Error('falha de fechamento'); };
    const log = t.mock.method(logger, 'error', () => {});
    await gerenciador.encerrarGerenciador(client);
    assert.match(log.mock.calls[0].arguments[0], /Erro ao encerrar.*falha de fechamento/);
});

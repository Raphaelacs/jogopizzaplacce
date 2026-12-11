import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import { fileURLToPath } from 'url';
import path from 'path';
import {
  obterOuCriarUsuario,
  perfilCompleto,
  salvarPersonalizacao,
  adicionarMoedas,
  registrarPartida,
  listarLoja,
  comprarItem,
  historicoDe
} from './database.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORTA = process.env.PORT || 3000;

const app = express();
const servidor = createServer(app);
const io = new Server(servidor);

app.use(express.static(path.join(__dirname, 'public')));

// ---------- Configurações do jogo ----------
const TAMANHOS_VALIDOS = [4, 6, 8];
const LIMITE_MAPA = 30; // o mapa vai de -30 a +30 em x e z
const TEMPO_PARTIDA = 5 * 60; // segundos
const DISTANCIA_CAPTURA = 1.6;
const DISTANCIA_TERMINAL = 4;
const RECOMPENSA_BANDIDO = 100;
const RECOMPENSA_POLICIA = 50;

const VELOCIDADE = { policia: 5, bandido: 5.5, sprint: 8.5 };
const ESTAMINA_MAX = 100;

// Portão principal (fica no fundo do pátio)
const PORTAO = { z: 28, larguraMeia: 3 };

// Terminais espalhados pelo mapa (tipo = qual minigame abre)
const TERMINAIS_BASE = [
  { id: 0, x: -20, z: 5, tipo: 'memoria' },
  { id: 1, x: 20, z: 5, tipo: 'palavra' },
  { id: 2, x: -10, z: -15, tipo: 'fios' },
  { id: 3, x: 12, z: -12, tipo: 'memoria' },
  { id: 4, x: 0, z: 15, tipo: 'palavra' }
];

// Spawns: bandidos nas celas, policiais no centro da delegacia
function posicaoCela(indice) {
  return { x: -26 + indice * 2.5, z: -24 };
}
function posicaoPolicia(indice) {
  return { x: -4 + indice * 2.5, z: 0 };
}

// ---------- Salas ----------
const salas = new Map(); // id da sala -> sala
let contadorSalas = 1;

function criarSala(tamanho) {
  const sala = {
    id: 'sala' + contadorSalas++,
    tamanho,
    jogadores: new Map(), // socket.id -> jogador
    estado: 'espera', // espera | contagem | jogando | fim
    terminais: [],
    portaoAberto: false,
    intervaloJogo: null,
    temporizador: null,
    tempoRestante: TEMPO_PARTIDA
  };
  salas.set(sala.id, sala);
  return sala;
}

function salaDoJogador(socketId) {
  for (const sala of salas.values()) {
    if (sala.jogadores.has(socketId)) return sala;
  }
  return null;
}

function jogadorPublico(j) {
  return {
    id: j.id,
    nickname: j.nickname,
    chapeu: j.chapeu,
    estilo: j.estilo,
    time: j.time,
    x: j.x,
    z: j.z,
    rotY: j.rotY,
    anim: j.anim,
    preso: j.preso,
    estamina: Math.round(j.estamina)
  };
}

function enviarSala(sala) {
  io.to(sala.id).emit('salaAtualizada', {
    id: sala.id,
    tamanho: sala.tamanho,
    estado: sala.estado,
    lider: sala.jogadores.keys().next().value,
    jogadores: [...sala.jogadores.values()].map((j) => ({
      id: j.id,
      nickname: j.nickname,
      chapeu: j.chapeu,
      estilo: j.estilo
    }))
  });
}

function embaralhar(lista) {
  const copia = [...lista];
  for (let i = copia.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copia[i], copia[j]] = [copia[j], copia[i]];
  }
  return copia;
}

function limitar(valor, min, max) {
  return Math.max(min, Math.min(max, valor));
}

function velocidadeMaxima(j) {
  if (j.time === 'policia') return VELOCIDADE.policia;
  return j.sprint ? VELOCIDADE.sprint : VELOCIDADE.bandido;
}

// ---------- Início da partida ----------
function iniciarContagem(sala) {
  if (sala.estado !== 'espera') return;
  if (sala.jogadores.size < 4 || sala.jogadores.size % 2 !== 0) return;

  sala.estado = 'contagem';
  enviarSala(sala);
  io.to(sala.id).emit('contagem', 5);
  sala.temporizador = setTimeout(() => iniciarPartida(sala), 5000);
}

function iniciarPartida(sala) {
  if (sala.jogadores.size < 4 || sala.jogadores.size % 2 !== 0) {
    sala.estado = 'espera';
    enviarSala(sala);
    return;
  }

  sala.estado = 'jogando';
  sala.portaoAberto = false;
  sala.tempoRestante = TEMPO_PARTIDA;
  sala.terminais = TERMINAIS_BASE.map((t) => ({ ...t, concluido: false }));

  // divide 50% para cada time
  const sorteados = embaralhar([...sala.jogadores.values()]);
  const metade = sorteados.length / 2;
  let indicePolicia = 0;
  let indiceBandido = 0;

  sorteados.forEach((j, i) => {
    j.time = i < metade ? 'policia' : 'bandido';
    const pos = j.time === 'policia' ? posicaoPolicia(indicePolicia++) : posicaoCela(indiceBandido++);
    j.x = pos.x;
    j.z = pos.z;
    j.rotY = 0;
    j.anim = 'parado';
    j.preso = false;
    j.sprint = false;
    j.estamina = ESTAMINA_MAX;
    j.ultimaAtt = Date.now();
  });

  io.to(sala.id).emit('partidaIniciada', {
    jogadores: sorteados.map(jogadorPublico),
    terminais: sala.terminais,
    limite: LIMITE_MAPA,
    portao: PORTAO,
    tempo: TEMPO_PARTIDA
  });

  sala.intervaloJogo = setInterval(() => atualizarSala(sala), 50);
}

// ---------- Loop da partida (20 vezes por segundo) ----------
function atualizarSala(sala) {
  if (sala.estado !== 'jogando') return;
  const dt = 0.05;

  sala.tempoRestante -= dt;

  const jogadores = [...sala.jogadores.values()];

  // estamina dos bandidos
  for (const j of jogadores) {
    if (j.time !== 'bandido') continue;
    if (j.sprint && j.estamina > 0) {
      j.estamina = Math.max(0, j.estamina - 25 * dt);
      if (j.estamina === 0) j.sprint = false;
    } else {
      j.estamina = Math.min(ESTAMINA_MAX, j.estamina + 12 * dt);
    }
  }

  // captura: policial chegou muito perto de um bandido livre
  const policiais = jogadores.filter((j) => j.time === 'policia');
  const bandidos = jogadores.filter((j) => j.time === 'bandido' && !j.preso);

  for (const bandido of bandidos) {
    for (const policial of policiais) {
      const distancia = Math.hypot(bandido.x - policial.x, bandido.z - policial.z);
      if (distancia < DISTANCIA_CAPTURA) {
        bandido.preso = true;
        bandido.anim = 'preso';
        // manda o bandido de volta para a cela
        const celas = jogadores.filter((j) => j.time === 'bandido');
        const pos = posicaoCela(celas.indexOf(bandido));
        bandido.x = pos.x;
        bandido.z = pos.z;
        io.to(sala.id).emit('jogadorPreso', { id: bandido.id, por: policial.id, x: pos.x, z: pos.z });
        break;
      }
    }
  }

  // estado enviado para todos
  io.to(sala.id).emit('estado', {
    jogadores: jogadores.map(jogadorPublico),
    tempo: Math.ceil(sala.tempoRestante)
  });

  verificarFim(sala);
}

function verificarFim(sala) {
  if (sala.estado !== 'jogando') return;

  const jogadores = [...sala.jogadores.values()];
  const bandidos = jogadores.filter((j) => j.time === 'bandido');
  const policiais = jogadores.filter((j) => j.time === 'policia');

  if (bandidos.length === 0 || bandidos.every((b) => b.preso)) {
    terminarPartida(sala, 'policia');
  } else if (policiais.length === 0) {
    terminarPartida(sala, 'bandido');
  } else if (sala.tempoRestante <= 0) {
    // acabou o tempo e ninguém fugiu: policiais vencem
    terminarPartida(sala, 'policia');
  }
}

function terminarPartida(sala, vencedor) {
  if (sala.estado !== 'jogando') return;
  sala.estado = 'fim';
  clearInterval(sala.intervaloJogo);

  const recompensas = {};
  for (const j of sala.jogadores.values()) {
    const venceu = j.time === vencedor;
    let moedas = 0;
    if (venceu) {
      moedas = vencedor === 'bandido' ? RECOMPENSA_BANDIDO : RECOMPENSA_POLICIA;
      adicionarMoedas(j.usuarioId, moedas);
    }
    registrarPartida(j.usuarioId, j.time, venceu, moedas);
    recompensas[j.id] = moedas;
    io.to(j.id).emit('perfilAtualizado', perfilCompleto(j.usuarioId));
  }

  io.to(sala.id).emit('fimDePartida', {
    vencedor,
    recompensas,
    jogadores: [...sala.jogadores.values()].map(jogadorPublico)
  });

  // depois de 15 segundos todo mundo volta pro lobby
  setTimeout(() => {
    for (const id of sala.jogadores.keys()) {
      const s = io.sockets.sockets.get(id);
      if (s) s.leave(sala.id);
    }
    salas.delete(sala.id);
    io.to([...sala.jogadores.keys()]).emit('voltarLobby');
  }, 15000);
}

function verificarFuga(sala, j) {
  if (!sala.portaoAberto) return;
  if (j.time !== 'bandido' || j.preso) return;
  if (j.z >= PORTAO.z + 1 && Math.abs(j.x) <= PORTAO.larguraMeia) {
    terminarPartida(sala, 'bandido');
  }
}

function removerDaSala(socket) {
  const sala = salaDoJogador(socket.id);
  if (!sala) return;

  sala.jogadores.delete(socket.id);
  socket.leave(sala.id);

  if (sala.jogadores.size === 0) {
    clearTimeout(sala.temporizador);
    clearInterval(sala.intervaloJogo);
    salas.delete(sala.id);
    return;
  }

  if (sala.estado === 'contagem') {
    // cancela a contagem se a sala ficou inválida
    clearTimeout(sala.temporizador);
    sala.estado = 'espera';
  }

  io.to(sala.id).emit('jogadorSaiu', { id: socket.id });
  enviarSala(sala);
  verificarFim(sala);
}

// ---------- Conexões ----------
io.on('connection', (socket) => {
  let usuarioId = null;

  socket.on('entrar', (dados, responder) => {
    const nickname = String(dados?.nickname || '').trim();
    if (!/^[A-Za-z0-9_À-ú ]{3,16}$/.test(nickname)) {
      return responder?.({ ok: false, erro: 'Nickname deve ter de 3 a 16 caracteres' });
    }
    const perfil = obterOuCriarUsuario(nickname);
    usuarioId = perfil.id;
    responder?.({
      ok: true,
      perfil,
      loja: listarLoja(usuarioId),
      historico: historicoDe(usuarioId)
    });
  });

  socket.on('salvarPersonalizacao', (dados, responder) => {
    if (!usuarioId) return;
    const ok = salvarPersonalizacao(usuarioId, String(dados?.chapeu), dados?.estilo);
    responder?.({ ok, perfil: perfilCompleto(usuarioId) });
  });

  socket.on('comprarItem', (itemId, responder) => {
    if (!usuarioId) return;
    const resultado = comprarItem(usuarioId, Number(itemId));
    responder?.({
      ...resultado,
      perfil: perfilCompleto(usuarioId),
      loja: listarLoja(usuarioId)
    });
  });

  socket.on('entrarSala', (tamanho, responder) => {
    if (!usuarioId) return;
    tamanho = Number(tamanho);
    if (!TAMANHOS_VALIDOS.includes(tamanho)) {
      return responder?.({ ok: false, erro: 'Tamanho de sala inválido' });
    }
    if (salaDoJogador(socket.id)) {
      return responder?.({ ok: false, erro: 'Você já está em uma sala' });
    }

    // procura sala aberta do mesmo tamanho, senão cria uma
    let sala = [...salas.values()].find(
      (s) => s.tamanho === tamanho && s.estado === 'espera' && s.jogadores.size < tamanho
    );
    if (!sala) sala = criarSala(tamanho);

    const perfil = perfilCompleto(usuarioId);
    sala.jogadores.set(socket.id, {
      id: socket.id,
      usuarioId,
      nickname: perfil.nickname,
      chapeu: perfil.chapeu,
      estilo: perfil.estilo,
      time: null,
      x: 0,
      z: 0,
      rotY: 0,
      anim: 'parado',
      preso: false,
      sprint: false,
      estamina: ESTAMINA_MAX,
      ultimaAtt: Date.now()
    });
    socket.join(sala.id);
    responder?.({ ok: true, salaId: sala.id });
    enviarSala(sala);

    // sala cheia: começa sozinha
    if (sala.jogadores.size === sala.tamanho) iniciarContagem(sala);
  });

  // o líder pode começar antes da sala encher, desde que o número seja par (mínimo 4)
  socket.on('iniciarAgora', (_dados, responder) => {
    const sala = salaDoJogador(socket.id);
    if (!sala || sala.estado !== 'espera') return;
    const lider = sala.jogadores.keys().next().value;
    if (lider !== socket.id) return responder?.({ ok: false, erro: 'Só o líder pode iniciar' });
    if (sala.jogadores.size < 4 || sala.jogadores.size % 2 !== 0) {
      return responder?.({ ok: false, erro: 'Precisa de um número par de jogadores (mínimo 4)' });
    }
    iniciarContagem(sala);
    responder?.({ ok: true });
  });

  socket.on('sairSala', () => removerDaSala(socket));

  // ---------- Movimento com validação ----------
  socket.on('mover', (dados) => {
    const sala = salaDoJogador(socket.id);
    if (!sala || sala.estado !== 'jogando') return;
    const j = sala.jogadores.get(socket.id);
    if (!j || j.preso) return;

    if (![dados?.x, dados?.z, dados?.rotY].every(Number.isFinite)) return;

    const agora = Date.now();
    const dt = Math.min((agora - j.ultimaAtt) / 1000, 0.25);
    j.ultimaAtt = agora;

    // o sprint só vale se o bandido tem estamina
    j.sprint = j.time === 'bandido' && !!dados.sprint && j.estamina > 0;

    // validação: não pode andar mais do que a velocidade permite (com uma folga pro lag)
    const distancia = Math.hypot(dados.x - j.x, dados.z - j.z);
    const maximo = velocidadeMaxima(j) * dt * 1.3 + 0.3;
    if (distancia > maximo) {
      socket.emit('correcao', { x: j.x, z: j.z });
      return;
    }

    j.x = limitar(dados.x, -LIMITE_MAPA, LIMITE_MAPA);
    j.z = limitar(dados.z, -LIMITE_MAPA, LIMITE_MAPA);
    j.rotY = dados.rotY;
    j.anim = ['parado', 'andando', 'correndo'].includes(dados.anim) ? dados.anim : 'parado';

    verificarFuga(sala, j);
  });

  // ---------- Tarefas dos bandidos ----------
  socket.on('tarefaConcluida', (terminalId, responder) => {
    const sala = salaDoJogador(socket.id);
    if (!sala || sala.estado !== 'jogando') return;
    const j = sala.jogadores.get(socket.id);
    if (!j || j.time !== 'bandido' || j.preso) return;

    const terminal = sala.terminais.find((t) => t.id === Number(terminalId));
    if (!terminal || terminal.concluido) return responder?.({ ok: false });

    const distancia = Math.hypot(j.x - terminal.x, j.z - terminal.z);
    if (distancia > DISTANCIA_TERMINAL) return responder?.({ ok: false, erro: 'Longe demais' });

    terminal.concluido = true;
    io.to(sala.id).emit('terminalConcluido', { id: terminal.id, por: j.id });
    responder?.({ ok: true });

    if (sala.terminais.every((t) => t.concluido)) {
      sala.portaoAberto = true;
      io.to(sala.id).emit('portaoAberto');
    }
  });

  socket.on('disconnect', () => removerDaSala(socket));
});

servidor.listen(PORTA, () => {
  console.log(`Servidor rodando em http://localhost:${PORTA}`);
});

import Database from 'better-sqlite3';

const db = new Database('jogo.db');
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ---------- Criação automática das tabelas ----------
db.exec(`
CREATE TABLE IF NOT EXISTS usuarios (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nickname TEXT NOT NULL UNIQUE,
  moedas INTEGER NOT NULL DEFAULT 0,
  chapeu TEXT NOT NULL DEFAULT 'nenhum',
  estilo INTEGER NOT NULL DEFAULT 0,
  vitorias_policia INTEGER NOT NULL DEFAULT 0,
  vitorias_bandido INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS itens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  nome TEXT NOT NULL,
  preco INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS inventario (
  usuario_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  PRIMARY KEY (usuario_id, item_id),
  FOREIGN KEY (usuario_id) REFERENCES usuarios(id),
  FOREIGN KEY (item_id) REFERENCES itens(id)
);

CREATE TABLE IF NOT EXISTS historico (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  usuario_id INTEGER NOT NULL,
  time TEXT NOT NULL,
  venceu INTEGER NOT NULL,
  moedas_ganhas INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (usuario_id) REFERENCES usuarios(id)
);
`);

// Itens da loja (os de preço 0 já vêm liberados para todo mundo)
const itensIniciais = [
  { slug: 'nenhum', nome: 'Sem chapéu', preco: 0 },
  { slug: 'bone', nome: 'Boné', preco: 0 },
  { slug: 'gorro', nome: 'Gorro', preco: 100 },
  { slug: 'oculos', nome: 'Óculos escuros', preco: 120 },
  { slug: 'cartola', nome: 'Cartola', preco: 150 }
];

const inserirItem = db.prepare('INSERT OR IGNORE INTO itens (slug, nome, preco) VALUES (?, ?, ?)');
for (const item of itensIniciais) {
  inserirItem.run(item.slug, item.nome, item.preco);
}

// ---------- Comandos preparados ----------
const buscarPorNick = db.prepare('SELECT * FROM usuarios WHERE nickname = ?');
const buscarPorId = db.prepare('SELECT * FROM usuarios WHERE id = ?');
const criarUsuario = db.prepare('INSERT INTO usuarios (nickname) VALUES (?)');
const itensGratis = db.prepare('SELECT id FROM itens WHERE preco = 0');
const darItem = db.prepare('INSERT OR IGNORE INTO inventario (usuario_id, item_id) VALUES (?, ?)');
const inventarioDe = db.prepare(`
  SELECT itens.slug FROM inventario
  JOIN itens ON itens.id = inventario.item_id
  WHERE inventario.usuario_id = ?
`);
const buscarItem = db.prepare('SELECT * FROM itens WHERE id = ?');
const temItem = db.prepare('SELECT 1 FROM inventario WHERE usuario_id = ? AND item_id = ?');
const temItemPorSlug = db.prepare(`
  SELECT 1 FROM inventario
  JOIN itens ON itens.id = inventario.item_id
  WHERE inventario.usuario_id = ? AND itens.slug = ?
`);

// ---------- Funções usadas pelo servidor ----------
export function perfilCompleto(id) {
  const u = buscarPorId.get(id);
  if (!u) return null;
  const inventario = inventarioDe.all(id).map((linha) => linha.slug);
  return { ...u, inventario };
}

export function obterOuCriarUsuario(nickname) {
  let usuario = buscarPorNick.get(nickname);
  if (!usuario) {
    const info = criarUsuario.run(nickname);
    const id = info.lastInsertRowid;
    for (const item of itensGratis.all()) {
      darItem.run(id, item.id);
    }
    usuario = buscarPorId.get(id);
  }
  return perfilCompleto(usuario.id);
}

export function salvarPersonalizacao(usuarioId, chapeu, estilo) {
  // só deixa usar chapéu que o jogador tem no inventário
  if (!temItemPorSlug.get(usuarioId, chapeu)) return false;
  const estiloNumero = Number(estilo);
  if (!Number.isInteger(estiloNumero) || estiloNumero < 0 || estiloNumero > 3) return false;
  db.prepare('UPDATE usuarios SET chapeu = ?, estilo = ? WHERE id = ?').run(chapeu, estiloNumero, usuarioId);
  return true;
}

export function adicionarMoedas(usuarioId, quantidade) {
  db.prepare('UPDATE usuarios SET moedas = moedas + ? WHERE id = ?').run(quantidade, usuarioId);
}

export function registrarPartida(usuarioId, time, venceu, moedasGanhas) {
  db.prepare('INSERT INTO historico (usuario_id, time, venceu, moedas_ganhas) VALUES (?, ?, ?, ?)')
    .run(usuarioId, time, venceu ? 1 : 0, moedasGanhas);

  if (venceu) {
    const coluna = time === 'policia' ? 'vitorias_policia' : 'vitorias_bandido';
    db.prepare(`UPDATE usuarios SET ${coluna} = ${coluna} + 1 WHERE id = ?`).run(usuarioId);
  }
}

export function listarLoja(usuarioId) {
  const itens = db.prepare('SELECT * FROM itens ORDER BY preco').all();
  return itens.map((item) => ({
    id: item.id,
    slug: item.slug,
    nome: item.nome,
    preco: item.preco,
    possui: !!temItem.get(usuarioId, item.id)
  }));
}

export function comprarItem(usuarioId, itemId) {
  const comprar = db.transaction(() => {
    const item = buscarItem.get(itemId);
    if (!item) return { ok: false, erro: 'Item não existe' };
    if (temItem.get(usuarioId, itemId)) return { ok: false, erro: 'Você já tem esse item' };

    const usuario = buscarPorId.get(usuarioId);
    if (usuario.moedas < item.preco) return { ok: false, erro: 'Moedas insuficientes' };

    db.prepare('UPDATE usuarios SET moedas = moedas - ? WHERE id = ?').run(item.preco, usuarioId);
    darItem.run(usuarioId, itemId);
    return { ok: true };
  });
  return comprar();
}

export function historicoDe(usuarioId, limite = 10) {
  return db.prepare('SELECT time, venceu, moedas_ganhas, data FROM historico WHERE usuario_id = ? ORDER BY id DESC LIMIT ?')
    .all(usuarioId, limite);
}

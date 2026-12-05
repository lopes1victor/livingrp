import type { Pool } from '../../db.js';

/**
 * Semente estática do banco de DIÁLOGOS (street_dialogues): cada um é um roteiro de 3 ou 4 falas {text, tone}
 * do pedestre, com fio (cada fala continua a anterior; o jogador pode intercalar a dele). Sem {gov}: quem
 * trata o jogador por "governador" são só os diálogos `audience: 'gov'`, sorteados apenas quando o pedestre o
 * reconhece; os `any` falam do governo e da cidade na terceira pessoa.
 *
 * Lacunas: {saud} (Bom dia/Boa tarde/Boa noite, abre frase), {saud_min} (minúscula, meio de frase),
 * {na_regiao} ("em Los Santos" ou "por aqui"), {turno} ("hoje de manhã", "hoje à tarde", "hoje à noite"),
 * {dia} (dia da semana minúsculo, para "hoje é {dia}"), {projeto} (título do projeto em votação, se
 * topic = voting, ou da lei sancionada, se topic = enacted). Topic só é sorteado quando o fato existe.
 * mood: pos/neg seguem a aprovação (sorteio ponderado); sem fatia neutra: a dispensa ("Tô com pressa") é
 * decidida antes e fica FORA da proporção.
 */
export type Topic = 'none' | 'voting' | 'enacted' | 'treasury';
export type DMood = 'pos' | 'neg';
export type DIntent = 'any' | 'greeting' | 'directions' | 'government' | 'insult' | 'smalltalk';
export type DTone = 'saudacao' | 'concordar' | 'recusar' | 'agradecer' | 'reclamar' | 'xingar' | 'neutro';
export type DProfile = 'any' | 'talkative' | 'curt' | 'funny' | 'grumpy' | 'shy';
export type DAudience = 'any' | 'gov';
export interface DLine { text: string; tone: DTone }
export interface Dialogue {
  key: string;
  intent: DIntent;
  mood: DMood;
  topic: Topic;
  audience: DAudience;
  profile: DProfile;
  region?: string | null;
  lines: DLine[];
}
export const SLOTS = ['saud', 'saud_min', 'na_regiao', 'turno', 'dia', 'projeto'] as const;

type L = [DTone, string];
const D = (
  key: string, intent: DIntent, mood: DMood, topic: Topic, audience: DAudience, profile: DProfile, ...lines: L[]
): Dialogue => ({ key: `seed:${key}`, intent, mood, topic, audience, profile, lines: lines.map(([tone, text]) => ({ tone, text })) });

export const SEED_DIALOGUES: readonly Dialogue[] = [
  // ---------- Positivos ----------
  D('pos-oi-vizinhanca', 'greeting', 'pos', 'none', 'any', 'talkative',
    ['saudacao', '{saud}! Tá uma beleza de dia, né?'],
    ['concordar', 'Eu moro {na_regiao} faz anos e tô vendo a vizinhança melhorar.'],
    ['concordar', 'O pessoal da rua comenta que as coisas estão andando.'],
    ['agradecer', 'Se continuar assim, dá gosto de ficar por aqui.']),
  D('pos-oi-seco', 'greeting', 'pos', 'none', 'any', 'curt',
    ['saudacao', '{saud}.'],
    ['neutro', 'Tô de boa hoje, sem reclamar.'],
    ['concordar', 'Dia bom pra caminhar.']),
  D('pos-oi-piada', 'greeting', 'pos', 'none', 'any', 'funny',
    ['saudacao', '{saud}! Se for pedir dinheiro emprestado, já aviso que tô duro.'],
    ['neutro', 'Mas de bom humor eu tô, isso ninguém me tira.'],
    ['concordar', 'A cidade tá mais animada, até o ônibus chegou no horário.'],
    ['agradecer', 'Anota aí: milagre acontece.']),
  D('pos-oi-timido', 'greeting', 'pos', 'none', 'any', 'shy',
    ['saudacao', 'Ah... {saud_min}.'],
    ['neutro', 'Desculpa, não costumo conversar com gente que eu não conheço.'],
    ['concordar', 'Mas hoje tô de bom humor, a vizinhança anda mais tranquila.']),
  D('pos-rua-movimento', 'smalltalk', 'pos', 'none', 'any', 'talkative',
    ['neutro', 'Hoje é {dia} e olha como a rua tá movimentada.'],
    ['concordar', 'Dá pra ver o comércio girando, as lojas abrindo cedo.'],
    ['concordar', 'Meu primo montou uma barraquinha e tá vendendo bem.'],
    ['agradecer', 'Tomara que continue assim.']),
  D('pos-clima', 'smalltalk', 'pos', 'none', 'any', 'any',
    ['concordar', 'Tá um clima gostoso {turno}.'],
    ['neutro', 'Dá vontade de ficar parado só olhando o movimento.'],
    ['concordar', 'Quando a cidade funciona, a gente nem reclama.']),
  D('pos-governo-geral', 'government', 'pos', 'none', 'any', 'any',
    ['concordar', 'O governo? Olha, tô achando que melhorou.'],
    ['concordar', 'A prefeitura tá mais presente, vi obra rodando perto de casa.'],
    ['neutro', 'Ainda tem muito a fazer, mas pelo menos tem movimento.'],
    ['agradecer', 'Prefiro isso a ver tudo parado.']),
  D('pos-emprego', 'government', 'pos', 'none', 'any', 'talkative',
    ['agradecer', 'Meu cunhado arrumou emprego essa semana, finalmente.'],
    ['concordar', 'Fazia meses que ele procurava e nada.'],
    ['concordar', 'Agora a casa respira, até a minha irmã voltou a sorrir.'],
    ['agradecer', 'Se a coisa seguir assim, o povo se ajeita.']),
  D('pos-saude', 'smalltalk', 'pos', 'none', 'any', 'any',
    ['concordar', 'Fui no posto de saúde ontem e fui atendido rapidinho.'],
    ['agradecer', 'Primeira vez em anos que eu não passei a manhã inteira esperando.'],
    ['neutro', 'Dá até gosto de ver.']),
  D('pos-seguranca', 'smalltalk', 'pos', 'none', 'any', 'shy',
    ['concordar', 'Tem policiamento na esquina agora, repara.'],
    ['neutro', 'Minha filha volta da escola a pé e eu fico mais tranquilo.'],
    ['agradecer', 'Antes eu nem deixava.']),
  D('pos-transito', 'smalltalk', 'pos', 'none', 'any', 'funny',
    ['concordar', 'O trânsito {turno} até que anda, olha só.'],
    ['neutro', 'Taparam uns buracos da avenida, e eu quase estranhei o carro sem balançar.'],
    ['agradecer', 'Cheguei no serviço dez minutos mais cedo, vê se pode.']),
  D('pos-preco-mercado', 'smalltalk', 'pos', 'none', 'any', 'talkative',
    ['concordar', 'O mercado tá com preço mais controlado essa semana.'],
    ['neutro', 'Fiz a feira gastando menos do que eu imaginava.'],
    ['agradecer', 'Se segurar assim, a gente respira.'],
    ['concordar', 'Minha mulher até quis comprar sobremesa.']),
  D('pos-caminho', 'directions', 'pos', 'none', 'any', 'any',
    ['saudacao', 'Opa, claro, deixa eu pensar.'],
    ['neutro', 'Segue reto, vira na segunda à direita e depois é só olhar.'],
    ['concordar', 'Se errar, pergunta pra qualquer um, o pessoal daqui é gente boa.']),
  D('pos-caminho-piada', 'directions', 'pos', 'none', 'any', 'funny',
    ['neutro', 'Caminho? Tá falando com o cara certo... ou o errado.'],
    ['neutro', 'Eu moro aqui e me perco até em casa.'],
    ['concordar', 'Pergunta no mercado, eles sabem de tudo, até da vida alheia.']),
  D('pos-lei', 'government', 'pos', 'enacted', 'any', 'any',
    ['concordar', 'Viu a lei "{projeto}"? Foi sancionada.'],
    ['agradecer', 'Gostei, acho que vai ajudar quem trabalha.'],
    ['concordar', 'Já era hora de o governo olhar pra isso.']),
  D('pos-lei-gov', 'government', 'pos', 'enacted', 'gov', 'any',
    ['agradecer', 'Governador, a lei "{projeto}" foi sancionada e a gente agradece.'],
    ['concordar', 'Ajuda muita gente aqui na rua, de verdade.'],
    ['saudacao', 'O senhor está de parabéns.']),
  D('pos-votacao', 'government', 'pos', 'voting', 'any', 'talkative',
    ['neutro', 'Estão votando o projeto "{projeto}", sabia?'],
    ['concordar', 'Eu acho que tem que passar, é coisa que o povo pediu.'],
    ['neutro', 'Vou ficar de olho no resultado.']),
  D('pos-votacao-gov', 'government', 'pos', 'voting', 'gov', 'any',
    ['neutro', 'Governador, o projeto "{projeto}" está em votação.'],
    ['concordar', 'Torço para que passe, o povo precisa disso.'],
    ['agradecer', 'Pode contar com o apoio da gente {na_regiao}.']),
  D('pos-gov-voto', 'government', 'pos', 'none', 'gov', 'talkative',
    ['saudacao', 'Governador! Eu reconheço o senhor, sabia?'],
    ['concordar', 'Dá pra sentir a diferença {na_regiao}.'],
    ['concordar', 'Meu vizinho que era contra já está mudando de ideia.'],
    ['agradecer', 'Pode contar com o meu voto.']),
  D('pos-gov-seco', 'government', 'pos', 'none', 'gov', 'curt',
    ['saudacao', 'Governador, bom ver o senhor por aqui.'],
    ['concordar', 'Tô com o senhor, sem enrolação.'],
    ['neutro', 'É só continuar firme.']),
  D('pos-gov-timido', 'government', 'pos', 'none', 'gov', 'shy',
    ['neutro', 'Ah... o senhor é o governador, né?'],
    ['agradecer', 'Eu só queria agradecer.'],
    ['agradecer', 'Minha mãe conseguiu atendimento no posto sem enfrentar fila.'],
    ['saudacao', 'Obrigado, de verdade.']),
  D('pos-insulto-calma', 'insult', 'pos', 'none', 'any', 'any',
    ['recusar', 'Ei, calma, não precisa de grito.'],
    ['neutro', 'A gente conversa numa boa, a cidade é de todo mundo.'],
    ['neutro', 'Respira fundo e segue o dia, tá?']),
  D('pos-insulto-piada', 'insult', 'pos', 'none', 'any', 'funny',
    ['recusar', 'Opa, acordou nervoso hoje, hein?'],
    ['neutro', 'Se o dia tá ruim, uma água gelada ajuda.'],
    ['saudacao', 'Boa sorte aí, de coração.']),
  D('pos-qualquer', 'any', 'pos', 'none', 'any', 'any',
    ['neutro', 'Olha, eu não sou de muita conversa, mas hoje tô de bom humor.'],
    ['concordar', 'A vida deu uma trégua nos últimos tempos.'],
    ['saudacao', 'Se precisar de alguma coisa, pergunta.']),
  // ---------- Negativos ----------
  D('neg-oi-custo', 'greeting', 'neg', 'none', 'any', 'talkative',
    ['saudacao', '{saud}... se é que dá pra dizer que é bom.'],
    ['reclamar', 'Tá tudo caro, o dinheiro some antes do fim do mês.'],
    ['reclamar', 'Ontem paguei o dobro por uma compra que eu fazia pela metade.'],
    ['neutro', 'Enfim, boa sorte aí.']),
  D('neg-oi-seco', 'greeting', 'neg', 'none', 'any', 'curt',
    ['neutro', '{saud}.'],
    ['reclamar', 'Tá difícil por aqui.'],
    ['recusar', 'Ninguém liga mesmo.']),
  D('neg-oi-rabugento', 'greeting', 'neg', 'none', 'any', 'grumpy',
    ['recusar', 'O que é? Eu tava no meu canto.'],
    ['reclamar', 'Dia ruim, chão quebrado, ônibus atrasado.'],
    ['neutro', 'Se não é pra ajudar, deixa eu seguir.']),
  D('neg-oi-timido', 'greeting', 'neg', 'none', 'any', 'shy',
    ['neutro', 'Ah... {saud_min}.'],
    ['reclamar', 'Desculpa, tô meio cabisbaixo, as contas não fecham.'],
    ['neutro', 'Mas não é culpa sua, deixa pra lá.']),
  D('neg-governo-promessa', 'government', 'neg', 'none', 'any', 'grumpy',
    ['reclamar', 'Governo só promete, e depois some.'],
    ['reclamar', 'O custo de vida {na_regiao} só sobe e ninguém explica por quê.'],
    ['reclamar', 'Imposto alto, serviço ruim.'],
    ['xingar', 'Um absurdo, isso sim.']),
  D('neg-emprego', 'government', 'neg', 'none', 'any', 'talkative',
    ['reclamar', 'Meu cunhado tá há meses procurando emprego e nada.'],
    ['reclamar', 'Entrega currículo todo dia, o pessoal nem liga de volta.'],
    ['neutro', 'A casa dele tá no aperto, e a conta de luz não espera.'],
    ['reclamar', 'O governo precisava olhar pra isso.']),
  D('neg-saude', 'smalltalk', 'neg', 'none', 'any', 'any',
    ['reclamar', 'Passei a manhã inteira na fila do posto ontem.'],
    ['reclamar', 'No fim falaram que o médico não veio.'],
    ['neutro', 'Voltei pra casa com a mesma dor.']),
  D('neg-seguranca', 'smalltalk', 'neg', 'none', 'any', 'shy',
    ['reclamar', 'Não ando mais sozinho à noite, tenho medo.'],
    ['reclamar', 'Roubaram o celular de um vizinho aqui na esquina.'],
    ['neutro', 'Policiamento, nem sombra.']),
  D('neg-transito', 'smalltalk', 'neg', 'none', 'any', 'grumpy',
    ['reclamar', 'O trânsito {turno} tá um inferno.'],
    ['reclamar', 'Levei quarenta minutos pra andar dois quarteirões.'],
    ['xingar', 'E ainda tem buraco pra fechar o pacote.']),
  D('neg-custo-feira', 'smalltalk', 'neg', 'none', 'any', 'funny',
    ['reclamar', 'Viu o preço do café? Um assalto com nota fiscal.'],
    ['neutro', 'Daqui a pouco eu levo a cafeteira pro mercado só pra sentir o cheiro.'],
    ['reclamar', 'Brincadeira à parte, a feira tá pela hora da morte.']),
  D('neg-rotina', 'smalltalk', 'neg', 'none', 'any', 'any',
    ['reclamar', 'Hoje é {dia} e eu já tô cansado.'],
    ['neutro', 'É trabalhar, pagar conta, trabalhar de novo.'],
    ['neutro', 'A vida não anda como a gente esperava.']),
  D('neg-caminho', 'directions', 'neg', 'none', 'any', 'grumpy',
    ['recusar', 'Caminho? Eu mesmo me perco nessa cidade.'],
    ['reclamar', 'Mudam placa, fecham rua e não avisam ninguém.'],
    ['neutro', 'Pergunta pra outro, que eu tô com pressa.']),
  D('neg-caminho-curto', 'directions', 'neg', 'none', 'any', 'curt',
    ['neutro', 'Não sei.'],
    ['neutro', 'Tenta ali na frente.'],
    ['recusar', 'Eu é que não perco tempo com isso.']),
  D('neg-lei', 'government', 'neg', 'enacted', 'any', 'grumpy',
    ['reclamar', 'A lei "{projeto}"? Só serve pra encher bolso.'],
    ['reclamar', 'Sancionaram e eu continuo no aperto.'],
    ['recusar', 'Papel é papel, no bolso do povo não chega.']),
  D('neg-lei-gov', 'government', 'neg', 'enacted', 'gov', 'any',
    ['reclamar', 'Governador, com todo respeito, essa lei "{projeto}" não mudou a minha vida.'],
    ['reclamar', 'A gente continua contando moeda no fim do mês.'],
    ['neutro', 'Espero que o senhor olhe isso de perto.']),
  D('neg-votacao', 'government', 'neg', 'voting', 'any', 'any',
    ['reclamar', 'O projeto "{projeto}" está em votação e não resolve nada.'],
    ['reclamar', 'Querem votar isso e esquecem do povo da rua.'],
    ['recusar', 'Eu é que não voto neles de novo.']),
  D('neg-votacao-gov', 'government', 'neg', 'voting', 'gov', 'any',
    ['neutro', 'Governador, vão votar o projeto "{projeto}".'],
    ['reclamar', 'Pelo que eu ouvi, isso não resolve o que aperta a gente.'],
    ['neutro', 'Escuta o povo antes de decidir, por favor.']),
  D('neg-cofre', 'government', 'neg', 'treasury', 'any', 'talkative',
    ['reclamar', 'Dizem que o cofre do estado está vazio.'],
    ['reclamar', 'E ainda querem aumentar imposto, sem explicar pra onde foi o dinheiro.'],
    ['xingar', 'Alguém tá levando, só pode.'],
    ['neutro', 'Aqui na rua ninguém vê o retorno.']),
  D('neg-cofre-gov', 'government', 'neg', 'treasury', 'gov', 'any',
    ['reclamar', 'Governador, dizem que o cofre está vazio.'],
    ['reclamar', 'Se for verdade, a gente vai pagar a conta de novo.'],
    ['neutro', 'Só peço transparência.']),
  D('neg-gov-cobranca', 'government', 'neg', 'none', 'gov', 'grumpy',
    ['reclamar', 'Governador, cadê o que prometeram na campanha?'],
    ['reclamar', 'O custo de vida {na_regiao} não para de subir.'],
    ['recusar', 'Eu votei no senhor e tô arrependido.'],
    ['neutro', 'Mas ainda dá tempo de mudar.']),
  D('neg-gov-timido', 'government', 'neg', 'none', 'gov', 'shy',
    ['neutro', 'O senhor é o governador, não é?'],
    ['reclamar', 'Desculpa o jeito, mas as coisas estão difíceis.'],
    ['neutro', 'A gente só queria ser ouvido.']),
  D('neg-insulto', 'insult', 'neg', 'none', 'any', 'grumpy',
    ['xingar', 'Vai cuidar da sua vida!'],
    ['xingar', 'Respeita, rapaz!'],
    ['recusar', 'Olha a boca, que eu não tô aqui pra isso.']),
  D('neg-insulto-seco', 'insult', 'neg', 'none', 'any', 'curt',
    ['recusar', 'Tá de brincadeira.'],
    ['xingar', 'Não tenho tempo pra grosseria.'],
    ['neutro', 'Passar bem.']),
  D('neg-qualquer', 'any', 'neg', 'none', 'any', 'any',
    ['recusar', 'O que você quer comigo?'],
    ['reclamar', 'Tô cheio de problema pra resolver.'],
    ['recusar', 'Não é um bom momento.']),
  D('neg-qualquer-piada', 'any', 'neg', 'none', 'any', 'funny',
    ['neutro', 'Se for pra falar mal do governo, a fila é grande.'],
    ['reclamar', 'Eu sou o último, atrás do padeiro e do vizinho.'],
    ['neutro', 'Mas conversar de graça sempre ajuda.']),
];

/** Aprovação (−100..100 da pesquisa) em porcentagem de apoio (0..100): 0 → 50 %, +40 → 70 %. Sem pesquisa: 50. */
export function approvalPct(approval: number | null): number {
  if (approval === null || !Number.isFinite(approval)) return 50;
  return Math.max(0, Math.min(100, (approval + 100) / 2));
}

/** Contagem alvo do banco: pos/neg dividem `total` pela aprovação em % (70 % de 100 = 70 + 30). Sem fatia neutra. */
export function targetCounts(total: number, pct: number): { pos: number; neg: number } {
  const pos = Math.round((total * Math.max(0, Math.min(100, pct))) / 100);
  return { pos, neg: total - pos };
}

/**
 * Semeia o banco: insere ou ATUALIZA as linhas `source = 'seed'` (a chave é estável; correções de texto
 * chegam a bancos já semeados) e apaga as sementes que saíram do código. Linhas do refresco (`llm`) não são tocadas.
 */
export async function ensureSeedDialogues(pool: Pick<Pool, 'query'>): Promise<number> {
  let n = 0;
  for (const d of SEED_DIALOGUES) {
    const r = await pool.query(
      `INSERT INTO street_dialogues (key, intent, mood, topic, audience, profile, lines, source) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'seed')
       ON CONFLICT (key) DO UPDATE SET intent = EXCLUDED.intent, mood = EXCLUDED.mood, topic = EXCLUDED.topic,
         audience = EXCLUDED.audience, profile = EXCLUDED.profile, lines = EXCLUDED.lines
       WHERE street_dialogues.source = 'seed'`,
      [d.key, d.intent, d.mood, d.topic, d.audience, d.profile, JSON.stringify(d.lines)],
    );
    n += r.rowCount ?? 0;
  }
  await pool.query(`DELETE FROM street_dialogues WHERE source = 'seed' AND key <> ALL($1::text[])`, [SEED_DIALOGUES.map((d) => d.key)]);
  return n;
}

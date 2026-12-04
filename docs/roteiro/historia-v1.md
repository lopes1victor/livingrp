# Living World: bíblia da história, v5 (primeiro mandato, governança no centro)

Status: rascunho para revisão do usuário. Não é contrato de código. Números são ilustrativos e devem ser calibrados em `docs/economia-calibracao.md`. ADRs citados: 0009 (polícia, custódia), 0011 (instituições), 0012 (efeitos visíveis), 0013 (agressão e imersão), 0014 (leis).

---

## 1. Premissa e tom

Você é o governador recém-eleito do Estado de San Andreas, no primeiro mandato de 28 dias virtuais. O estado está quebrado: caixa no vermelho, folha atrasada, dívida cara, desemprego alto, serviços desmontando. Você herdou a conta, não o plano.

O jogo é governar. Orçamento, impostos, dívida, emprego, serviços e Assembleia formam o ciclo principal, e é daí que sai a maior parte dos dilemas. Corrupção, traição e jogo de poder ficam em volta: pressionam cada decisão de governo, oferecem atalhos e cobram depois. Não são o centro da trama.

Registro: drama político sério, frio e calculado, no estilo de série de prestígio. Personagens inteligentes, com motivos próprios. Nenhum vilão de cartum, nenhum herói de cartaz. Cada opção de cada decisão tem defensores dentro da história.

Monólogo interno: em momentos-chave, o governador pensa em texto sobre a tela, escrito pelo motor a partir de modelos próprios e das flags (seção 10.7). Uma vez por capítulo, pulável.

Regras de conteúdo: nenhum político, partido ou veículo real. Instituições (Força-Tarefa Federal, Ministério Público, Tribunal de Contas, agência de risco) são fictícias. Imersão (ADR 0013): nenhum NPC sabe que é NPC, e nenhum diálogo menciona "sistema", "missão" ou "dados".

### 1.1 Regras de decisão

- Decisão só existe quando pesa: muda caixa, dívida, nota, emprego, serviço, voto, flag de relação ou rumo. Fala de ambientação nunca vira escolha.
- Toda decisão-chave tem exatamente três opções. **A** é a posição de princípio, com custo alto. **B** é o meio-termo pragmático. **C** é o atalho de poder ou o expediente, com ganho imediato e cobrança depois. Nenhuma é "a certa".
- Cada opção mostra os números fiscais e o custo político: votos na Assembleia, sindicatos, mercado, regiões.

---

## 2. Estado inicial (dia 1)

| Indicador | Valor inicial | Como o motor calcula |
|---|---|---|
| Caixa | -$ 18 mi | Saldo acumulado, pode ser negativo (cheque especial do estado) |
| Receita semanal | $ 9,3 mi | Imposto de renda ($ 6,2 mi, alíquota 14%) + consumo ($ 3,1 mi, alíquota 12%) |
| Custeio semanal | $ 13,8 mi | Saúde $ 3,9 mi, segurança $ 3,6 mi, educação $ 3,4 mi, infraestrutura $ 2,9 mi |
| Dívida pública | $ 620 mi | Estoque de títulos |
| Juros semanais | $ 2,8 mi | Dívida x taxa de 0,45% por semana (nota B-) |
| Déficit semanal | -$ 7,3 mi | Receita - custeio - juros |
| Atrasados | Fornecedores $ 11 mi vencidos; folha de saúde e segurança com 9 dias de atraso, $ 2,2 mi | Contas a pagar vencidas |
| Nota de crédito | B-, perspectiva negativa | Afeta a taxa de títulos novos (+0,15 pp por semana) |
| Desemprego | 14,8% (Los Santos 12,1%, Sandy Shores 17,9%, Paleto Bay 16,2%) | Mercado de trabalho por região |
| Qualidade de serviço | Saúde 38, segurança 44, educação 52, infraestrutura 41 (0 a 100) | Execução do orçamento, atrasos, frota e obras |
| Frota da polícia parada | 31% (sem combustível) | Reflete atraso de pagamento |
| Obras paradas | 14 | Contratos suspensos por falta de pagamento |
| CESA (saneamento) | Prejuízo de $ 3 mi por semana; $ 14 mi parados em fundo de obras | Companhia estadual |
| Aprovação | 52% geral; renda baixa 41%, renda alta 63% | Opinião por coorte e região |
| Assembleia | 5 Aliança Costa Nova, 5 União do Interior, 5 Frente Operária | Maioria absoluta = 8 votos |

Índice de saúde fiscal (0 a 100), derivado: parte de caixa, dívida/receita anual, nota e atrasados. Começa em 22.

---

## 3. Elenco

| Personagem | Papel | Personalidade e agenda | Relação com o jogador |
|---|---|---|---|
| **Helena Prado** | Secretária de Fazenda | 57 anos, técnica, seca, não mente em número. Agenda: que o estado pague o que deve sem quebrar. | Principal voz da governança. Avisa do risco e cobra decisão. Sai se a conta for maquiada. |
| **Roberto Siqueira** | Chefe de segurança | Ex-policial, 56 anos, metódico. Quer mantê-lo vivo e ganhar verba. | Protege enquanto a segurança for prioridade. Se você usar a segurança para encobrir, afasta-se. |
| **Carlos** | Motorista oficial | 44 anos, calmo, conhece as ruas. Vive de ver tudo e não falar. | Leal por hábito. Fala só se for exposto ou no desfecho de delação. |
| **Denise Amorim** | Chefe de gabinete | 41 anos, ex-coordenadora de campanha. Sabe quem pagou o quê. | Guarda as dívidas de campanha. Sai se você escolher a via corrupta. |
| **Dora Quintal** | Vice-governadora | 52 anos, União do Interior. Quer a cadeira. | Aliada enquanto o governo for forte. Pode virar articuladora da cassação. |
| **Ademar Sudré** | Presidente da Assembleia | 63 anos, pragmático. Vende votos por cargo e guarda segredo como capital. | Controla o plenário. Pode ser comprado, chantageado ou derrubado. |
| **Lívia Canto** | Líder da oposição | 38 anos, Frente Operária, precisa. Quer prova, não grito. | Pede auditoria e CPI. É a mais perigosa porque tem razão nos números. |
| **Fátima Rezende** | Deputada da Aliança Costa Nova | 47 anos, de Paleto Bay, cansada de ser ignorada. | Voto de troca. Primeiro teste de lealdade partidária. |
| **Rafael "Rafa" Dutra** | Secretário de Infraestrutura, amigo de infância | 40 anos, carismático, fraco para dinheiro. | Desvia verba de emergência. Pode ser protegido, exposto ou usado. |
| **Nair Bastos** | Jornalista, *Costa Aberta* | 34 anos, faro para documento, não perde prazo. | Tem a dívida de jogo que você esconde. Negocia tanto quanto publica. |
| **Otávio Lessa** | Dono da Lessa Logística e do Fundo Porto Forte | 58 anos, simpático, cobra com elegância. | Financiou a campanha, empresta na emergência e quer a concessão do porto. |
| **Hugo Brandão** | Dono da Vanguarda Segurança Privada | 49 anos, ex-PM, fala baixo, tem amigos nas delegacias. | Perdeu contrato de prédios públicos. Por trás da emboscada ao comboio. |
| **Valdomiro "Mirim" Alves** | Líder do Sindicato dos Trabalhadores do Porto | 49 anos, barulhento, honesto, cansado de promessa. | Lidera o piquete e cobra justiça por Tiago. |
| **Gedeão Pinheiro** | Prefeito de Sandy Shores | 55 anos, populista, ruim de caixa. | Quer a barragem e a fábrica salvas. Vira rival se a culpa for empurrada para ele. |
| **Comandante Aurélio Dantas** | Comandante-geral da Polícia Estadual | 52 anos, rígido, protege os seus. Sem combustível, a tropa fica parada. | Dá a tropa e a investigação. Pode romper ou se comprometer. |
| **Juvenal Ramos** | Ex-governador, dono da rádio *Voz do Deserto* | 66 anos, teatral, antigo rival. | Adversário na reeleição. Guarda um passado que pode ser usado. |

---

## 4. Prólogo: "A Posse"

### 4.1 Cenas

**P1. Estacionamento (0:00 a 0:50).** Fade-in de 3 s, câmera por cima do ombro. Roberto: "Bom dia, senhor. A posse é às dez. O trânsito lá embaixo já travou." Sem decisão: a cena situa o jogador e ele caminha ao carro com Roberto.

**P2. A porta do carro (0:50 a 1:30).** Tavares abre a porta traseira direita, animação de segurança segurando a porta, câmera no ponto de vista da porta. Carlos: "Bom dia, governador. O caminho tá aberto." Tavares: "Cabeça baixa, senhor." Se o jogador não entrar em 30 s, Roberto repete o pedido.

**P3. Comboio (1:30 a 3:30).** Duas viaturas com sirene. Denise liga: "Nada de improviso no discurso." Depois, mais baixo: "O Otávio ligou de novo. Das dívidas de campanha a gente fala depois da posse." Sem escolha: a fala prepara a K1. O carro passa por um posto sem combustível e uma obra parada, e a escolta aparece visivelmente cansada.

**P4. Legion Square (3:30 a 5:00).** Câmera aérea, depois corte para o carro. Multidão de 60 pedestres: 32 aplaudindo (proporção dos 54% de Los Santos), 11 vaiando no norte com bandeiras do sindicato do porto (18% de oposição), 17 filmando na faixa neutra. Deputados no degrau, separados por partido. Ademar no púlpito, Dora ao lado, Lívia afastada, Fátima olhando para o carro. Otávio na primeira fila, aplaude sem entusiasmo e diz, baixo: "Governador, os nossos compromissos continuam de pé. A gente conversa com calma." Juvenal junto à van da *Voz do Deserto*. Roberto: "Caminhe ao meu lado, senhor, pela esquerda."

**P5. Escadaria (5:00 a 7:00).** Ademar: "A Assembleia o aguarda." Fátima: "Espero que o senhor cumpra o que prometeu." Lívia: "Prefiro ver o senhor cumprir a prometer." Nair grita: "Governador, o senhor vai manter o Porto Livre?" Decisão P-B, que pesa porque define a posição do governo no Porto Livre (K4):
- "Sim." `porto_promessa = sim`: o Porto Livre entra como prioridade; União do Interior cobra a contrapartida.
- "Vamos ver." `porto_promessa = duvida`: o sindicato do porto fica em alerta.
- Silêncio. `porto_promessa = silencio`: Lívia fica com a palavra e lidera a crítica.

**P6. Juramento (7:00 a 9:00).** Texto fixo: "Juro manter a Constituição do Estado de San Andreas, cumprir e fazer cumprir as leis, e governar com igual respeito a Los Santos, Sandy Shores e Paleto Bay, prestando contas à Assembleia e ao povo." Jogador responde "Juro." (obrigatório). Decisão P-C, que pesa porque define a prioridade inicial do orçamento (K16):
- "Vamos construir obras nas três regiões." `tom_discurso = obras`: infraestrutura sobe na proposta; +2 aprovação em Sandy Shores; a pressão das obras cresce.
- "A segurança do cidadão vem primeiro." `tom_discurso = seguranca`: segurança sobe na proposta; +2 em Paleto Bay; a conta da polícia fica maior.
- "Vou colocar as contas em dia." `tom_discurso = contas`: Helena ganha força; -1 aprovação em Los Santos; o orçamento sai mais apertado.

**P7. Relatório de transição (9:00 a 10:00).** Roberto: "Gabinete em vinte minutos, senhor." Helena entrega, no carro, um relatório de três páginas: caixa, folha atrasada, fornecedores vencidos, nota B- com perspectiva negativa. Denise: "Abre o /governo. É a sua mesa." O painel abre com quatro cartões: caixa, dívida, serviços, assembleia. Objetivo: "Chegar ao Palácio Estadual." Capítulo 1 começa ao entrar no gabinete.

### 4.2 Regras do prólogo

- Roda uma vez por personagem (`prologo_concluido`, gravada no juramento).
- Checkpoints: CP1 fim de P2, CP2 fim de P4, CP3 fim de P6.
- Pular aplica as escolhas já feitas e vai ao próximo CP. O juramento não pula, mas o texto avança após 3 s.

---

## 5. Flags de continuidade

### 5.1 Governança (estado do governo)

| Flag | Faixa | Significado |
|---|---|---|
| `caixa` | $ mi | Saldo do caixa, pode ser negativo |
| `divida` | $ mi | Estoque de títulos |
| `juros_semanais` | $ mi | Serviço da dívida por semana |
| `rating` | A, B+, B, B-, C, D | Nota de crédito, com perspectiva |
| `atrasados` | $ mi | Fornecedores e folha vencidos |
| `desemprego` | % por região | Taxa de desemprego |
| `servicos` | 0 a 100 por área | Saúde, segurança, educação, infraestrutura |
| `saude_fiscal` | 0 a 100 | Índice derivado (seção 2) |
| `aprovacao` | % por região e renda | Opinião do público |

### 5.2 Poder e integridade

| Flag | Faixa | Significado | Começa em |
|---|---|---|---|
| `integridade` | 0-100 | O quanto o governo é honesto | 60 |
| `poder` | 0-100 | Capacidade de mandar sem depender de ninguém | 20 |
| `lealdade_partido` | 0-100 | Apoio da Aliança Costa Nova | 60 |
| `confianca_publica` | 0-100 | Confiança além da aprovação | 50 |
| `progresso_investigacao` | 0-100 | Avanço da Força-Tarefa e do Ministério Público | 0 |
| `divida_lessa` | $ mi | O que você deve ao Fundo Porto Forte e a Otávio | 0 |
| `favores_devidos` | contador | Pessoas que devem um favor a você | 0 |
| `dossies` | contador | Dossiês sobre aliados e adversários | 0 |
| `controle_assembleia` | 0-15 | Votos controlados de forma confiável | 5 |
| `ledger` | enum | Livro-caixa: `intacto`, `parcial`, `entregue`, `queimado` | `intacto` |

### 5.3 Personagens

| Flag | Valores |
|---|---|
| `roberto_confianca` | -5 a +5 |
| `porto_promessa` | sim, duvida, silencio |
| `tom_discurso` | obras, seguranca, contas |
| `rafa_status` | ativo, demitido_devolveu, preso, protegido |
| `ademar_status` | aliado, negociando, hostil, chantageado |
| `aurelio_status` | cooperando, neutro, rompido, comprometido |
| `nair_status` | neutra, aliada, refem, inimiga |
| `hugo_status` | livre, preso, consultor, protegido |
| `dora_status` | aliada, ambiciosa, articuladora, subordinada |
| `juvenal_status` | em_disputa, silenciado, exposto |
| `helena_status` | ativa, saiu |
| `fundo_porto_forte` | sem_contrato, credor, concessionario |
| `retaliacao` | 0 ou 1 (K8-A) |
| `divida_hugo` | 0 ou 1 (K8-C) |

---

## 6. Decisões-chave

Cada decisão tem três opções. Os números estão em $ mi por semana, salvo indicação. A ordem segue os capítulos. K1 a K13 são as decisões originais, com o enquadramento ajustado à crise fiscal. K14 a K20 são as decisões de governança.

### Capítulo 1: A semana do caixa (dias 1 a 4)

**K14. A folha ou os credores (dia 1).** Helena quer decisão antes do almoço. A folha de saúde e segurança está atrasada há 9 dias ($ 2,2 mi). Fornecedores devem $ 11 mi.
- **A. Pagar a folha em dia e negociar com os fornecedores.** Caixa vai a -$ 20,2 mi. Os fornecedores vencidos crescem $ 1,5 mi por semana; três empresas param o hospital de Los Santos e a manutenção da frota. Servidores ganham confiança (saúde e segurança +6). Longo: fornecedores entram na justiça, e a nota cai para C se o atraso passar de 30 dias.
- **B. Pagar os credores ($ 9 mi) e pagar a folha em duas parcelas, três semanas depois.** Caixa vai a -$ 27 mi. A saúde faz paralisação de dois dias; a fila de emergência sobe e a aprovação entre servidores cai 6. Longo: a nota fica em B-, porque nenhum título deixou de ser pago. Helena fica, mas sem confiança no próprio número.
- **C. Ponte com o Fundo Porto Forte: $ 15 mi a 1,4% por semana, garantidos pela receita do porto por 5 anos.** Paga a folha e metade dos fornecedores. Congela as 14 obras paradas (economia de $ 4 mi por semana até o dia 7). Caixa vai a -$ 11 mi, com juros extras de $ 0,2 mi por semana. Longo: `fundo_porto_forte = credor`, `divida_lessa +15`, `favores_devidos +1` (Otávio). A receita do porto passa a ter dono.

**K15. Fechar a conta da semana (dia 3).** O déficit é de -$ 7,3 mi por semana. Você precisa escolher de onde sai o ajuste.
- **A. Subir o imposto de consumo de 12% para 17%.** Receita de consumo sobe $ 1,6 mi líquidos, porque o consumo cai 4% em três semanas. Déficit vai a -$ 5,7 mi. Renda baixa -5 de aprovação; a União do Interior, que representa lojistas, vota contra seus projetos da semana. Longo: desemprego no comércio +0,3 pp.
- **B. Cortar 12% do custeio ($ 1,7 mi por semana), em educação e segurança.** Déficit vai a -$ 5,6 mi. Educação cai 6 pontos e a frota da polícia sobe para 40% parada. A Frente Operária convoca protesto de professores. Longo: a insatisfação vira greve de servidores (K6).
- **C. Tomar $ 200 mi em títulos de 10 anos, a 0,6% por semana.** A taxa sobe por causa da nota B-. Caixa ganha $ 200 mi, mas o serviço da dívida sobe $ 1,2 mi por semana e o déficit operacional fica em -$ 8,5 mi. Longo: a conta só fecha com mais dívida. A revisão de nota no dia 12 tende a rebaixar para C se o déficit continuar.

**K1. A dívida de campanha (dia 4).** Denise traz a lista: Otávio pagou $ 8 mi à campanha por uma consultoria de fachada, fora da prestação de contas. Se você escolheu K14-C, a dívida já é do Fundo Porto Forte e soma.
- **A. Devolver a doação e publicar a origem.** Integridade +10, lealdade -10, Otávio `hostil`. Sem dívida, mas o Fundo Porto Forte se retira e a ponte de K14 precisa de outro credor.
- **B. Parcelar em três anos, com obras de saneamento em Los Santos sem licitação aberta.** `divida_lessa +8`, integridade -5. Gasto de infraestrutura sobe $ 0,6 mi por semana. Longo: as obras viram o contrato que Lívia procura em K16.
- **C. Aceitar a dívida e nomear o irmão de Otávio para a Secretaria de Obras.** `divida_lessa = 0`, `favores_devidos +1`, `poder +5`, integridade -15, lealdade +10. Longo: `progresso_investigacao +10`. Denise pede demissão e passa a falar com a imprensa.

### Capítulo 2: Lei orçamentária (dias 5 a 9)

**K16. O orçamento que a Assembleia precisa aprovar (dia 5, votação até o dia 8).** Maioria de 8 de 15 votos. O orçamento define as quatro áreas e o imposto de consumo que você fixou em K15.
- **A. Orçamento de serviços.** Saúde +15%, segurança +10%, educação +5%, infraestrutura -15%, com $ 120 mi de dívida extra. Serviços sobem 6 pontos em quatro semanas. A Frente Operária vota a favor; a União do Interior, contra, por causa das obras de Sandy Shores. Longo: serviço da dívida sobe $ 0,7 mi por semana, e a nota fica sob pressão.
- **B. Orçamento equilibrado.** 25% por área, reserva de contingência de 5% ($ 0,7 mi por semana) e teto de gasto de 2% ao ano. A Aliança vota a favor; a União se abstém se Gedeão não tiver obra. Longo: nota estável, serviços parados e ninguém se entusiasma.
- **C. Orçamento de obras.** Infraestrutura +30%, reativando as 14 obras paradas, com corte de 10% na educação. A União vota a favor e a Frente, contra. As obras geram 1,2 pp de emprego na construção em oito semanas. Longo: a licitação passa pela mesma rede de empreiteiras de K1-B e do Fundo Porto Forte.

**K2. Dinheiro para a barragem de Sandy Shores (dia 8).** A barragem precisa de $ 14 mi agora. Há $ 14 mi parados na CESA, vindos de um fundo de obras abastecido pela Lessa. Esse valor equivale a quatro semanas de folha de saúde e segurança: se a barragem levar o dinheiro, a folha volta a atrasar. A segunda enchente chega no dia 14 se nada for feito.
- **A. Recusar e seguir a licitação.** Cinco semanas de espera. A enchente volta no dia 14, com 3 mortes e 200 casas afetadas (efeito visível, ADR 0012). Folha segue em dia. Integridade +10. Longo: confiança de Sandy Shores -20, e Gedeão vira adversário.
- **B. Aceitar com auditoria do Tribunal de Contas.** Barragem em 10 dias, mas os $ 14 mi entram na dívida nova (juros +$ 0,6 mi por semana). Integridade -5, `progresso_investigacao +10`. A auditoria deixa registro para Lívia.
- **C. Aceitar e pagar 12% de comissão ao caixa da máquina de Ademar.** Barragem em 6 dias, custo de $ 14 mi mais $ 1,7 mi de comissão. Integridade -15, `controle_assembleia +2`, `favores_devidos +1` (Ademar). Longo: o pagamento fica no livro (K9).

**K4. O preço da maioria (dia 8).** Ademar exige cargos para o bloco da União do Interior em troca do voto no orçamento e no Porto Livre. O Porto Livre reduz a taxa do porto e exige contrapartidas que a Lessa quer.
- **A. Recusar a barganha e disputar cada voto em público.** Integridade +8. Sem acordo, o orçamento cai com 7 votos. `ademar_status = hostil`, e Ademar passa a bloquear os projetos do governo. Longo: sem orçamento aprovado, o gasto segue pelo ano anterior, com a folha pressionada.
- **B. Nomear técnicos indicados pelo bloco, com currículo verificável.** 8 votos, integridade -3, lealdade +5. Dois desses técnicos viram voz de CPI na K8.
- **C. Entregar à máquina a diretoria da CESA e os contratos de Paleto Bay.** 9 votos, integridade -15, `controle_assembleia +3`, `ademar_status = aliado`. A CESA vira caixa de pagamento da máquina (K18).

**K11. O dossiê sobre Ademar (dia 9).** Denise encontra um empréstimo de Ademar a um sobrinho, feito com verba de uma comissão da Assembleia. Não é crime comprovado, mas é escândalo, e o orçamento depende de Ademar.
- **A. Levar ao plenário e pedir a saída de Ademar da presidência.** Integridade +6. `ademar_status = hostil`. O bloco da União fica contra; o orçamento precisa de nova negociação com Dora.
- **B. Guardar o dossiê e negociar: Ademar conduz a sessão com neutralidade e ganha uma comissão para o bloco.** `ademar_status = negociando`, `controle_assembleia +3`, `dossies +1`, `favores_devidos +1`. O orçamento passa com 9 votos.
- **C. Chantagem: Ademar vota com o governo em todos os projetos e arquiva a CPI de Lívia.** `ademar_status = chantageado`, `controle_assembleia +6`, `poder +10`, `dossies +1`. Se o dossiê vazar, a Assembleia inteira fica contra você (E4 ganha força).

**K3. Rafa e o desvio (dia 10).** Rafa desviou $ 1,2 mi do fundo dos abrigos da enchente com notas superfaturadas de água. Só Helena e um auditor sabem. O dinheiro desviado era o que faltava para a saúde do mês.
- **A. Expor: demissão e encaminhamento ao Ministério Público.** Integridade +8, `rafa_status = preso`, `confianca_publica +5`. A amizade acaba, e a família vira notícia.
- **B. Devolução do dinheiro e demissão em silêncio.** `rafa_status = demitido_devolveu`. Se a auditoria de K2-B achar o desvio, confiança -15.
- **C. Esconder e tapar o rombo com verba de saúde.** `rafa_status = protegido`, saúde -$ 1,2 mi, `dossies +1`, integridade -12. Serviço de saúde cai 4 e a fila sobe. Rafa vira alavanca: você o segura, e ele também segura você.

### Capítulo 3: Dívida e nota (dias 10 a 13)

**K17. Renegociar a dívida de $ 620 mi (dia 10, antes da revisão de nota no dia 12).** Os juros consomem $ 2,8 mi por semana. A nota é o único caminho de volta ao mercado barato.
- **A. Pedir deságio de 10% aos credores.** Perde $ 62 mi de valor de face, e os juros caem para 0,3% por semana (economia de $ 1,2 mi por semana). Nota sobe para B. O Fundo Porto Forte perde parte do papel e reclama. Lívia pede auditoria de todos os credores. Longo: `saude_fiscal +15`, mas o mercado cobra transparência.
- **B. Alongar o prazo de 4 para 10 anos, sem perda.** Juros de 0,4% por semana (economia de $ 0,6 mi). Nota B- estável. Custo total maior, sem escândalo. Longo: a dívida vira problema de outro governo.
- **C. Dar em garantia a receita do porto por 15 anos e a concessão do terminal ao Fundo Porto Forte.** Juros de 0,35% por semana (economia de $ 0,9 mi). Nota sobe para B. O porto deixa de ser do estado na prática. Longo: `fundo_porto_forte = concessionario`, `poder +10`, e o porto passa a servir à Lessa.

**K18. O futuro da CESA (dia 11).** A companhia de saneamento dá prejuízo de $ 3 mi por semana, tem 1.100 funcionários e é o caixa oculto de K2, K6 e K11. Ninguém quer ficar com ela sem pagar caro.
- **A. Manter e reestruturar.** Corte de diretoria, auditoria externa e plano de 2 anos: economia de $ 40 mi e 310 demissões graduais. Qualidade da água sobe 5 pontos em um ano. O sindicato aceita com greve de advertência. Longo: a CESA deixa de ser caixa de ninguém.
- **B. Vender 49% a um consórcio com cláusula de tarifa e investimento.** Caixa +$ 120 mi, dívida -$ 120 mi, juros -$ 0,5 mi por semana. Empregos mantidos por 18 meses. Longo: a tarifa sobe 8% no segundo ano, e o consórcio cobra o contrato.
- **C. Vender inteira ao consórcio indicado pela máquina de Ademar.** Caixa +$ 180 mi em 30 dias, empregos garantidos por 12 meses, preço 15% abaixo do laudo. Ademar e o bloco votam com você (`controle_assembleia +4`). Longo: comissão oculta no contrato, que vira a prova central do livro (K9).

### Capítulo 4: Desemprego e pressão política (dias 14 a 18)

**K19. A fábrica de Sandy Shores (dia 14).** A Dunas Peças fecha o galpão em 30 dias: 1.400 postos. O desemprego de Sandy Shores sobe de 17,9% para 21,4% se nada for feito. Gedeão pede ação imediata.
- **A. Subsídio salarial de 3 meses para manter 60% dos postos.** Custo de $ 6 mi, financiado com dívida nova. Desemprego de Sandy Shores cai 2,1 pp por três meses. A fábrica fecha no sexto mês de qualquer jeito. Longo: a conta do subsídio some do orçamento, e o problema volta com outro nome.
- **B. Qualificação e transporte para vagas em obras e no porto de Los Santos.** Custo de $ 2,5 mi, 400 vagas em seis semanas. Cerca de 300 famílias se mudam para Los Santos, e a escola e o trânsito sofrem (efeito visível). Longo: Sandy Shores perde população e receita de consumo.
- **C. Isenção de imposto por 10 anos para a Lessa ocupar o galpão com operação logística.** Receita cai $ 0,8 mi por semana. 900 vagas em nove meses. Longo: `fundo_porto_forte = concessionario` se K14-C ou K17-C foi escolhida; a isenção volta no desfecho E2.

**K12. O pacto de Dora (dia 16).** Dora oferece apoio à reeleição e silêncio sobre a CESA e Rafa, em troca de Secretaria-Geral e promessa pública de sucessão em dois anos.
- **A. Recusar a sucessão e dizer em público que a vice não será candidata.** Integridade +4, lealdade -8, `dora_status = ambiciosa`. Ela procura apoio fora do governo.
- **B. Assinar acordo escrito com limites: sucessão só com votos e aprovação.** `dora_status = aliada`, `favores_devidos +1`, `poder +5`. Dora fica presa ao acordo, e cada cláusula vira instrumento seu.
- **C. Trair: divulgar a conversa gravada em que Dora pede cargos e sucessão.** `dora_status = articuladora` (acelera a cassação), `dossies +1`, lealdade -10. Ademar e o bloco se assustam e votam mais com você (`controle_assembleia +2`).

**K7. O segredo de Nair (dia 18).** Nair tem documentos: uma dívida de jogo de $ 2,4 mi num cassino da Costa Dourada, paga por um terceiro, que é o Fundo Porto Forte.
- **A. Confessar antes da publicação e admitir o pagamento.** Confiança -10 no início e +6 em dois meses. `progresso_investigacao +15`. Otávio `hostil`, Nair `aliada`.
- **B. Negociar exclusiva: Nair publica depois da eleição, em troca de acesso e da obra de Sandy Shores.** Integridade -6, `nair_status = refem`. Se ela publicar na hora errada, a eleição fica em risco (E4).
- **C. Ameaçar com processo por calúnia e vigilância da Vanguarda.** Nair cala por três dias, integridade -15. Ela publica mesmo assim, com "intimidação" na manchete: confiança -15, `dossies +1` (sobre Nair).

### Capítulo 5: Serviços em colapso (dias 19 a 23)

**K5. Tiago e a viatura (dia 19).** No piquete do porto, o sargento Leandro Pires atira bala de borracha de perto e atinge Tiago Monteiro, 17 anos, que perde a visão de um olho. O vídeo tem 40 mil visualizações em duas horas.
- **A. Afastar os policiais, pedir inquérito externo e assumir publicamente.** Integridade +12, confiança +8. Aurélio rompe e ameaça renunciar. A tropa entra em operação padrão (K6).
- **B. Inquérito interno de 30 dias, suspensão e indenização de $ 1,5 mi por acordo com sigilo.** Integridade -3, `aurelio_status = cooperando`. Se o sigilo vazar, a confiança cai 20.
- **C. Assumir a versão da polícia e pedir calma.** O piquete se dissolve em 4 dias. Integridade -15, confiança -12. Aurélio fica `comprometido` com você (`favores_devidos +1`). A família entra com processo.

**K6. Polícia ou hospital (dia 20).** A polícia está sem combustível e em operação padrão. O reajuste de 9% na folha de segurança custa $ 0,3 mi por semana. A ala nova do Hospital de Paleto Bay custa $ 22 mi, e a fila de Los Santos chega a nove horas.
- **A. Reajuste de 9% e ala nova congelada.** Operação padrão acaba, frota volta a 80% com combustível de $ 0,4 mi por semana. Fila de emergência em Paleto Bay sobe (visível). Confiança -10 em Paleto Bay. Longo: o hospital vira o problema da eleição.
- **B. Reajuste de 4% e combustível parcial; ala adiada um ano.** Frota a 65%. Ninguém fica satisfeito. Aurélio fica neutro. Longo: o sindicato de saúde ameaça greve na semana 4.
- **C. Reajuste de 9% pago com a sobra da CESA (K18-C ou o caixa oculto de K2).** Ninguém perde no curto prazo, mas integridade -10 e entrada no livro. Quando a trilha aparecer (K8), a polícia também fica exposta.

**K8. A emboscada e a Vanguarda (dia 22).** Pickup com três homens bloqueia o comboio perto da Route 68. Carlos saiu bem, Lima foi hospitalizado. Os homens são da Vanguarda, que perdeu o contrato de prédios públicos na K18. A Vanguarda mantém ligação com dois delegados.
- **A. Entregar o rastro à Força-Tarefa Federal.** `progresso_investigacao +25`, Hugo `preso`, `retaliacao = 1`. Lealdade -10. Aurélio perde proteção interna e cobra da polícia.
- **B. Acordo: Hugo deixa a Vanguarda e vira consultor pago pela CESA.** `hugo_status = consultor`, progresso -10, integridade -8. O custo de $ 0,6 mi por semana entra no orçamento de segurança.
- **C. Proteger Hugo: tirar o rastro da polícia civil e deixar o caso sem autor.** `hugo_status = protegido`, `divida_hugo = 1`, progresso -20, integridade -20, `aurelio_status = comprometido`. Roberto percebe e se afasta (`roberto_confianca -3`).

### Capítulo 6: Ano eleitoral (dias 24 a 28)

**K20. O orçamento de ano eleitoral (dia 24).** Você precisa de uma peça que agrade antes da eleição sem quebrar o estado de vez. Helena mostra a conta: o déficit não pode passar de -$ 4 mi por semana para a nota não cair a C.
- **A. Equilíbrio fiscal rígido: superávit de $ 1 mi por semana, sem obra nova.** Nota sobe para B+ se o déficit fechar. Serviços caem 3 pontos. Servidores ficam contra, e a campanha perde as obras. Longo: `saude_fiscal +10`.
- **B. Déficit controlado de -$ 4 mi por semana, com obras de Sandy Shores e reajuste de professores.** Nota fica em B-. Serviços sobem 4 pontos e a aprovação de Sandy Shores sobe 4. Longo: a dívida cresce $ 60 mi até o fim do mandato.
- **C. Pacote eleitoral financiado pelo Fundo Porto Forte: bônus, obras e reajuste geral.** Caixa sobe $ 80 mi no curto prazo, serviços sobem 8 pontos, aprovação +6. Juros de $ 1,4 mi por semana e nota C. Longo: `fundo_porto_forte = credor`, `divida_lessa +80`. Se perder a eleição, o estado entra em colapso logo depois.

**K9. O livro-caixa (dia 25).** Um contador da CESA entrega um livro com pagamentos: Fundo Porto Forte, máquina de Ademar, Hugo, o caso de Rafa. Ele pede proteção.
- **A. Entregar o livro inteiro à Força-Tarefa, sem negociar.** `ledger = entregue`, progresso +40. Você pode perder o cargo (E5) ou abrir mão dele para denunciar (E8).
- **B. Entregar só o que compromete os outros.** `ledger = parcial`, progresso +20, confiança -5, `poder +5`. Se o contador ou Nair revelarem o resto, E6 se abre.
- **C. Usar o livro como moeda com cada um dos citados.** `ledger = intacto`, `poder +20`, `favores_devidos +3`. Cada entrega vira dívida de quem recebe. Qualquer um pode vazar o livro (E4 e E6 ficam possíveis).

**K13. O passado de Juvenal (dia 26).** Juvenal aceitou $ 600 mil de um empreiteiro dois anos antes da eleição. Você tem os documentos por meio de Hugo, se Hugo não estiver preso.
- **A. Não usar o passado e vencer por obra.** Integridade +3, `juvenal_status = em_disputa`. Juvenal continua no ataque.
- **B. Pacto de silêncio: Juvenal tira a rádio do ataque e você não publica.** `juvenal_status = silenciado`, `dossies +1`, `favores_devidos +1`.
- **C. Publicar por meio de terceiro e destruir a candidatura dele.** `juvenal_status = exposto`, `poder +15`, confiança -10 se a mão do governo aparecer.

**K10. O último debate (dia 27).** Juvenal ataca a dívida, o porto e a fábrica de Sandy Shores.
- **A. Dizer a verdade sobre a dívida e sobre o que foi decidido.** Confiança +6 se `integridade >= 50`, senão -6. Os números valem mais do que a promessa.
- **B. Mostrar as obras e reconhecer um erro menor.** Confiança +2, sem ruptura.
- **C. Atacar o passado de Juvenal com documento verdadeiro.** Aprovação de Los Santos -3, manchete no dia 28, reforço da imagem de quem manda. Só funciona se `juvenal_status = exposto`.

---

## 7. Eventos de capítulo (sem escolha, mas com efeito)

- **Dia 6:** Juvenal convoca a rádio para dizer que a dívida é de quem governou antes de você.
- **Dia 7:** primeiro fechamento semanal. Relatório com receita, gasto, caixa e aprovação. Caixa abaixo de $ 40 mi dispara o modelo "déficit de caixa".
- **Dia 12:** revisão de nota. Com K15-C e déficit persistente, a nota cai para C. Com K17-A ou K17-C, sobe para B.
- **Dia 14:** segunda enchente de Sandy Shores, se K2-A foi escolhida. Efeito direto em serviços e desemprego.
- **Dia 17:** juros sobem por nota. Serviço da dívida ganha 0,1 pp por semana até o fim do mandato.
- **Dia 23:** balanço do mandato: caixa, dívida, nota, desemprego e serviços aparecem na tela de apuração.

---

## 8. Desfechos

Avaliados nesta ordem. O primeiro com condições verdadeiras no dia 28 (ou no evento de gatilho) abre. A avaliação mede governança primeiro e depois integridade e poder.

Critérios de governança, usados em todos: `saude_fiscal`, `desemprego` médio, `servicos` médio e `atrasados`.

**E1. Salvou o estado, limpo.** Condições: `saude_fiscal >= 65`, `desemprego` médio <= 11%, `servicos` médio >= 55, `integridade >= 70`, `ledger` em `entregue` ou `intacto`, `poder < 40`.
- Última cena: apuração na sala do Palácio. Helena entrega o relatório final sem comentário. Roberto aperta a mão do jogador.
- Epílogo: um ano depois, a nota está em B+. Nair escreve sobre o que ficou por fazer, sem mentir sobre o que foi feito.

**E2. Salvou o estado, mas vendeu.** Condições: `saude_fiscal >= 60`, `servicos` médio >= 50, `integridade < 40`, `favores_devidos >= 5`, `fundo_porto_forte = concessionario`, `ledger` em `parcial` ou `queimado`.
- Última cena: inauguração do terminal do porto, com o logo da Lessa na fachada e a sua mão no corte da fita.
- Epílogo: o estado volta a pagar, mas o porto e a água são da Lessa. Helena é processada por um tributo que você assinou.

**E3. Reeleito com a conta aberta.** Condições: `saude_fiscal < 45`, `confianca_publica >= 50`, `aprovacao` geral >= 50 e vitória na apuração com o pacote de K20-C.
- Última cena: festa do partido, com as contas do estado sobre a mesa e a nota de C.
- Epílogo: o próximo governo herda o colapso. O jogador vira exemplo do que não se deve fazer em cursos de administração pública, e volta a disputar.

**E4. Quebrou e perdeu.** Condições: `saude_fiscal < 40`, `desemprego` médio >= 16%, `servicos` médio < 40, perda da eleição.
- Última cena: Juvenal sobe ao palanque. Você assiste à apuração pela TV da sala de Helena, que já tem as malas prontas.
- Epílogo: a dívida do estado passa de $ 800 mi e a nota cai para D. Você responde a três processos, e nenhum vai a julgamento. Sai como o governador que o estado não aguentou.

**E5. Cassado no meio da crise.** Condições: `saude_fiscal < 50`, `lealdade_partido < 30`, `dora_status = articuladora`, `confianca_publica < 35`, `progresso_investigacao` entre 40 e 75. Gatilho: dia 26, depois de K9-A ou K9-B. São necessários 10 votos (dois terços).
- Última cena: sessão de cassação. Lívia lê a acusação com as planilhas. Dora sobe ao palanque com o discurso pronto.
- Epílogo: Dora governa e promete a reconstrução. Você responde a processo sem prisão, a não ser que o livro seja entregue depois.

**E6. Preso pela Força-Tarefa.** Condições: `progresso_investigacao >= 80`, `integridade < 40`, `ledger` em `parcial` ou `intacto` (com cópia fora de você). Gatilho: dia 27 ou 28.
- Última cena: operação federal no Palácio. Algemas, carro sem escolta. Helena testemunha, se ainda estiver no prédio.
- Epílogo: pena curta em tempo real (ADR 0009 §7), sem inelegibilidade. Rafa, se `protegido`, é preso junto.

**E7. Atentado: fuga ou morte política.** Condições: `retaliacao = 1` e `roberto_confianca <= 0`, ou escolta reduzida pela K6-B. Gatilho: dia 26.
- E7a, fuga: Roberto retira você. Avião para Paleto Bay, sem despedida.
- E7b, morte: o atentado é fatal na história e o mandato termina com funeral televisionado. Por regra do MVP, a morte não é permanente (Qbox, hospital e respawn). O personagem segue como cidadão.
- Epílogo: Hugo é preso (E7a) ou livre (E7b). Aurélio pede demissão.

**E8. Delator.** Condições: K9-A, `integridade >= 50`, renúncia no dia 26.
- Última cena: renúncia na Assembleia. Você entrega a cópia do livro a Lívia e à Força-Tarefa na frente dos deputados, com transmissão de rádio sem música.
- Epílogo: a máquina de Ademar cai, a CESA vai à intervenção e o Fundo Porto Forte perde a concessão. Você perde a carreira pública e mantém a integridade. Roberto e Carlos confirmam o que viram.

**E9. Sem contrapeso ou fiador.** Duas variantes, de poder máximo.
- E9a, reeleito sem contrapeso: `poder >= 75`, `controle_assembleia >= 10`, `dossies >= 3`, `integridade < 50`, Juvenal `silenciado` ou `exposto`. Última cena: a Assembleia aprova a "lei de ordem pública" com votos da máquina, e Lívia deixa o plenário sem falar. Epílogo: anos depois, um cofre do Palácio guarda os dossiês. Nunca é aberto.
- E9b, fiador: `poder >= 70`, Dora `subordinada` ou `aliada`, e a opção de não disputar a reeleição (K13-B ou K10-B). Última cena: jantar privado com o novo governador. Você serve o vinho. Epílogo: você não tem cargo, mas decide quem cai. Monólogo final sobre o poder como dívida que ninguém paga inteira.

---

## 9. Quem protege, trai e cobra

- **Helena:** fica enquanto o número for honesto. Se K14-B ou K15-C maquiarem a conta, sai (`helena_status = saiu`) e depõe em E8.
- **Roberto:** protege enquanto a segurança for prioridade. Com K8-C ou K5-C, afasta-se e só atende a escolta com ordem da Assembleia.
- **Carlos:** só fala com E8 ou se você usar o carro para encobrir (K9-C com `roberto_confianca <= -2`).
- **Denise:** sai com K1-C. Se fica, é a única que avisa do risco político.
- **Dora:** aliada até `confianca_publica < 40` e `lealdade_partido < 40`. Com K12-C, articuladora. Com K12-B, presa ao contrato.
- **Ademar:** vende o voto enquanto ganha. Com K11-C, é chantageado e obedece por medo. Com K11-A, hostil.
- **Rafa:** com K3-C, é alavanca sua e pode ser entregue em E6. Com K3-A, é exposto e vira inimigo.
- **Gedeão:** aliado se a barragem e a fábrica forem resolvidas (K2-B, K19-A ou K19-B). Rival se a culpa for empurrada para ele.
- **Aurélio:** aliado enquanto não houver K8-C. Depois, é o chefe que você precisa manter pela tropa.
- **Nair:** neutra, aliada (K7-A), refém (K7-B) ou inimiga (K7-C), e escolhe a última manchete.
- **Mirim:** cobra K5 até o fim. Com K5-C, lidera o protesto contra você.
- **Juvenal:** em disputa, silenciado (K13-B) ou exposto (K13-C).

---

## 10. Motor econômico, painel e notas de implementação

### 10.1 Sistemas econômicos a construir primeiro

Nenhum dos itens abaixo existe no motor hoje. Ordem de construção:

1. **Caixa com saldo negativo e folha.** Saldo aceita valor negativo. Folha mensal com dia de pagamento. Atraso gera `atrasados`, com dias de atraso e penalidade (paralisação, queda de serviço, queda de aprovação entre servidores).
2. **Dívida pública e juros.** Estoque de títulos, taxa semanal que depende da nota, serviço da dívida automático no fechamento. Emissão de dívida nova com taxa de mercado.
3. **Nota de crédito.** Escala A a D com perspectiva. Revisão no dia 12 e a cada 14 dias. A nota muda a taxa dos títulos novos e o índice de saúde fiscal.
4. **Mercado de trabalho por região.** Desemprego sobe com fechamento de fábrica, queda de consumo e corte de custeio. Desce com obra, subsídio e qualificação. Migração entre regiões é o efeito de médio prazo (ADR 0014, função "migrar").
5. **Qualidade de serviço.** Saúde, segurança, educação e infraestrutura derivam da execução do orçamento, do atraso de folha, da frota e das obras paradas. Qualidade alimenta aprovação e, pela ADR 0012, o que se vê na cidade.
6. **Empresas estatais.** CESA com prejuízo, quadro de funcionários e opções de venda parcial ou total (K18).
7. **Credores privados.** Fundo Porto Forte como credor, com juros, garantias e concessão (K14-C, K17-C, K19-C).

### 10.2 Painel /governo

- **Caixa:** saldo, receita e custeio por semana, juros e déficit em barras. Atrasados em destaque se houver.
- **Dívida:** estoque, taxa, serviço semanal, nota e perspectiva.
- **Impostos:** tabela com alíquota atual, receita, tendência e um controle para propor nova alíquota com impacto estimado em caixa, consumo e aprovação.
- **Emprego:** desemprego por região em tabela, com variação.
- **Serviços:** quatro barras (saúde, segurança, educação, infraestrutura), com frota e obras paradas.
- **Projetos de lei:** lista de linhas com tema, resumo, autor, datas e status. Clique abre o detalhe e a votação.
- **Decisões:** cada decisão-chave aparece como cartão com as três opções e o impacto estimado em números.

### 10.3 Motor de decisão e missão

- Estados de missão: `bloqueada`, `disponivel`, `ativa`, `concluida_sucesso`, `concluida_fracasso`, `abandonada`.
- Decisão-chave é um registro com `id`, exatamente três `opcoes` (efeitos declarados em números) e `escolha`. O motor recusa publicar decisão sem três opções ou sem efeito mensurável.
- Flags ficam numa tabela por personagem, lida só pelo motor. Toda alteração grava a decisão que a causou.
- Desfechos são função pura sobre as flags e os indicadores econômicos, testável sem a ponte.

### 10.4 Checkpoints, saves e prólogo

- Prólogo: CP1, CP2, CP3. Início de cada capítulo.
- Cada passo, cada decisão e cada fechamento semanal são salvos. Queda do servidor volta ao último passo concluído.
- `prologo_concluido` gravada no juramento. Reconexão nunca repete.
- Pular aplica as escolhas já feitas. Não aplica escolhas não feitas.

### 10.5 Capacidades novas da ponte

A ponte negocia capacidades no handshake. O motor usa só o que foi negociado.

| Capacidade | O que faz | Fallback |
|---|---|---|
| `cutscene.camera` | Câmera com interpolação e corte | Fade e corte seco |
| `ped.spawn_scripted` | Ped em posição, direção e cenário, com limite | Cena sem figurante |
| `crowd.spawn_batch` | Multidão com tags (aplaude, vaia, filma) | Máximo de 12 |
| `ped.speech_native` | Fala ambiente nativa pelo tom | Só legenda |
| `ped.door_anim` | Ped abre porta do veículo | Porta abre sem animação |
| `subtitle.show` / `blip.set` / `hud.objective_text` | Legenda, marcador, texto de objetivo | Chat de sistema |
| `vehicle.spawn_hidden_convoy` | Escolta nasce escondida a 150-330 m | Escolta aparece na frente |
| `decision.prompt` | Cartão de três opções com números | Comando de chat |
| `monologue.overlay` | Texto de monólogo pulável | Legenda no centro |

Regras: a ponte só executa. Recurso de terceiro (npwd, Qbox) não é editado, só via hook ou API pública. Expressividade (rosto, olhar, boca com fala nativa, cenários) fica na camada compartilhada da ponte.

### 10.6 Falas de rua

Diálogo de 3 a 4 falas. A proporção de positivo e negativo segue a aprovação da região, com uma faixa neutra pequena. Falas mudam com o estado da economia (fábrica fechada, fila de hospital, obra parada). A IA atualiza o banco com fatos reais, sem mencionar simulação.

### 10.7 Monólogo interno

- Modelos próprios, um por tema (caixa, dívida, traição, poder, perda), com variáveis de flags e indicadores. Exemplo de forma: "Ninguém vota com o coração. Votam com a conta que ainda não chegou."
- Uma vez por capítulo, pulável, nunca repetido com o mesmo texto no mesmo save.

---

## 11. Duração de jogo

Estimativas para um jogador que joga cerca de 2 horas por dia. Duas medidas: o tempo de calendário real que o capítulo ocupa e o tempo de jogo que ele consome.

### 11.1 Como os dias virtuais viram tempo real

Com `time_scale 1`, 1 dia virtual = 24 horas reais. O mundo anda com o jogador offline. Portanto:
- O mandato de 28 dias virtuais dura 28 dias reais, quatro semanas.
- Um jogador de 2 h/dia passa cerca de 56 h no mandato inteiro, espalhadas em 28 dias. O restante é o mundo rodando sem ele.
- O fechamento semanal acontece só quatro vezes no mandato (dias 7, 14, 21 e 28). Isso deixa a economia lenta para o jogador.

| Bloco | Dias virtuais | Calendário real (time_scale 1) | Tempo de jogo com 2 h/dia | Tempo ativo de conteúdo |
|---|---|---|---|---|
| Prólogo | dia 1 (cenas de 0:00 a 10:00) | 1 dia | ~0,3 h | ~0,3 h |
| Capítulo 1 (K14, K15, K1) | 1 a 4 | 4 dias | ~8 h | ~3,5 h |
| Capítulo 2 (K16, K2, K4, K11, K3) | 5 a 9 | 5 dias | ~10 h | ~4,5 h |
| Capítulo 3 (K17, K18) | 10 a 13 | 4 dias | ~8 h | ~3,5 h |
| Capítulo 4 (K19, K12, K7) | 14 a 18 | 5 dias | ~10 h | ~4,5 h |
| Capítulo 5 (K5, K6, K8) | 19 a 23 | 5 dias | ~10 h | ~4,5 h |
| Capítulo 6 (K20, K9, K13, K10) | 24 a 28 | 5 dias | ~10 h | ~5 h |
| Epílogo e desfecho | fim do dia 28 | — | ~0,5 h | ~0,5 h |
| **Total** | **28** | **28 dias** | **~56 h** | **~27 h** |

"Tempo de jogo com 2 h/dia" é o que o jogador tem disponível no período. "Tempo ativo de conteúdo" é o que o capítulo consome sem esperar o mundo: leitura, decisão, missões e cenas. A diferença é tempo de espera, em que ele observa o mundo, lê o painel ou simplesmente não entra.

### 11.2 Opções de compressão

1. **time_scale 1, mandato de 28 dias (recomendado).** O mundo, a economia e a Assembleia mantêm o ritmo real. Um jogador de 2 h/dia acompanha um dia por dia. Prazos como "duas horas reais" para Nair fazem sentido. Custo: a história leva um mês de calendário.
2. **time_scale 4 (1 dia virtual = 6 h reais).** O mandato dura 7 dias reais. Com 2 h/dia, o jogador tem cerca de 14 h para cerca de 27 h de conteúdo. Decisões expiram entre as sessões e a história fica apertada. Não recomendado sem pausa offline.
3. **time_scale 24 (1 dia virtual = 1 h real).** O mandato acaba em cerca de 28 horas de calendário, mesmo que o jogador não entre. Só funciona com pausa do relógio quando o jogador está offline, o que é uma mudança de engine.
4. **Mandato de 14 dias com `time_scale 1`.** Os capítulos caem pela metade (2 e 4 viram um só cada; 1 e 3 se fundem). Dá cerca de 28 h de jogo em duas semanas, para quem quer uma versão curta. Custo: corta a Assembleia e a dívida pela metade, e é preciso reescrever as datas das decisões.

**Recomendação:** manter `time_scale 1` e o mandato de 28 dias. Ele é o único que respeita o mundo vivo e o ritmo de 2 h/dia sem mexer no motor. Se a história precisar ser mais curta, a opção 4 é melhor que comprimir o relógio. Há ainda uma mudança barata: passar o fechamento semanal para duas vezes por semana (a cada 3,5 dias), o que dobra o número de fechamentos de 4 para 8 e deixa a economia mais legível para o jogador.

---

## 12. Ordem de construção e estimativas

Estimativas em horas de relógio do nosso fluxo (escrita, revisão, correção e mergecheck). Cada etapa só começa após o teste do usuário na anterior. Quando o usuário joga, só se escreve código; a suíte roda com o PC livre.

**Motor econômico (antes de qualquer capítulo):**
1. Caixa negativo, folha, atrasados e custeio com dia de pagamento: 4 a 5 h.
2. Dívida, juros e nota de crédito com revisão: 4 a 5 h.
3. Desemprego por região e qualidade de serviço: 4 a 5 h.
4. Painel /governo (caixa, dívida, impostos, emprego, serviços, projetos): 5 a 6 h, com teste do usuário.
- Total: 17 a 21 h de relógio.

**Prólogo "A Posse":**
1. Motor de decisão, flags, checkpoints e `prologo_concluido`: 4 a 5 h.
2. Ponte: câmera, ped, multidão, porta, legenda, pular, cartão de decisão e monólogo: 5 a 6 h.
3. Cenas P1 a P4: 3 a 4 h. Teste do usuário.
4. P5 a P7 (escadaria, juramento, relatório de transição): 3 a 4 h. Teste do usuário.
- Total: 15 a 19 h de relógio.

**Capítulo 1 (K14, K15, K1):** 7 a 9 h, com teste de ponta a ponta (log e banco) antes de chamar o usuário.

**Capítulos 2 e 3 (K16, K2, K4, K11, K3, K17, K18):** 12 a 15 h, em dois PRs. K16 é a peça central, com teste de votação.

**Capítulos 4 a 6 e desfechos (K19, K12, K7, K5, K6, K8, K20, K9, K13, K10, E1 a E9):** 20 a 26 h, em três PRs. Primeiro a função pura de desfecho e os testes de indicadores. Depois as cenas de final.

---

## 13. Pontos em aberto para o usuário

1. **Escala do tempo.** Decidir entre as quatro opções da seção 11.2. A recomendação é `time_scale 1` com mandato de 28 dias e fechamento duas vezes por semana.
2. **Escala do estado.** Os números (caixa de -$ 18 mi, dívida de $ 620 mi) foram calibrados para um mandato difícil. Confirmar em `docs/economia-calibracao.md` antes de fixar.
3. **Morte (E7b).** No MVP não há morte permanente. Confirmar se o final de atentado sem morte real basta.
4. **Caminhos de poder.** E9 e as traições (K12-C, K11-C) são finais de poder máximo. Confirmar o nível de dureza aceito e se a chantagem deve ter custo social imediato.
5. **Moeda.** "$" genérico. Confirmar a unidade antes de fixar valores.
6. **Ordem dos capítulos 2 e 3.** Em paralelo no calendário. Se o motor não suportar dois capítulos ativos, K16 começa no dia 5 e K17 no dia 12.
7. **Dívida de jogo (K7).** É tema de vida pessoal (Onda 2). Confirmar o encaixe antes do capítulo 4.

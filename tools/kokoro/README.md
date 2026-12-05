# Kokoro: adaptador da voz no jogo

O Kokoro dá voz à Dora (mulheres), ao Alex e ao Santa (parte da rua). O motor fala com ele por este adaptador, de dois jeitos:

- **Worker persistente**, pela variável `LW_VOICE_KOKORO_WORKER`. É o da hora e o do lote.
  - O modelo carrega uma vez e as três vozes são aquecidas no boot do motor.
  - Cada fala vai numa linha JSON. Sobra só a geração, de 2 a 4 s por frase curta.
- **Um processo por fala**, pela variável `LW_VOICE_KOKORO_CMD`. Serve só para o lote sem worker.
  - O modelo carrega de novo a cada fala, o que leva de 3 a 8 s.
  - Na hora, isso passa do prazo da ponte.

## Instalação

1. Instale as dependências em `tools/kokoro` com o `npm ci` (as versões, inclusive as transitivas, estão fixas no `package-lock.json`):
   - `kokoro-js` 1.2.1, que traz o `@huggingface/transformers` e o `onnxruntime-node`;
   - `koffi` 3.4.0.

   Se você já tem uma instalação, como `D:/LivingWorld/tts/kokoro` no Dell, aponte `LW_KOKORO_HOME` para ela.

2. Deixe o modelo e as vozes no disco. O adaptador roda sem rede (`allowRemoteModels = false`).
   - **Modelo:** `onnx-community/Kokoro-82M-v1.0-ONNX` em fp32, no cache do transformers, em `node_modules/@huggingface/transformers/.cache/onnx-community/Kokoro-82M-v1.0-ONNX/`. São os arquivos `config.json`, `tokenizer.json`, `tokenizer_config.json` e `onnx/model.onnx`, este com 325 MB.
   - **Vozes:** `node_modules/kokoro-js/voices/pf_dora.bin`, `pm_alex.bin` e `pm_santa.bin`.

3. Aponte o espeak-ng do Piper para a fonetização em pt-br. O fonemizador do kokoro-js só faz inglês.
   - `LW_KOKORO_ESPEAK_DIR` é a pasta com o `espeak-ng.dll` e o `espeak-ng-data`.
   - No Dell, é `D:/LivingWorld/tts/piper`.

| Variável | O que é | Padrão |
|---|---|---|
| `LW_KOKORO_HOME` | pasta com o `node_modules` do kokoro-js | esta pasta |
| `LW_KOKORO_ESPEAK_DIR` | pasta do espeak-ng (a do Piper) | obrigatória |
| `LW_KOKORO_DTYPE` | precisão do modelo | `fp32` |

## No `.env` do motor

```
LW_VOICE_KOKORO_WORKER=node D:/LivingWorld/livingrp/tools/kokoro/kokoro.mjs --serve
# só para o lote sem worker:
# LW_VOICE_KOKORO_CMD=node D:/LivingWorld/livingrp/tools/kokoro/kokoro.mjs --voice {voice} --text-file {text_file} --out {out}
```

`LW_KOKORO_HOME` e `LW_KOKORO_ESPEAK_DIR` precisam estar no ambiente do motor. O worker herda as variáveis dele.

## Protocolo do worker

1. O worker carrega o modelo e escreve no stdout `{"ready":true,"load_ms":N}`.
2. Para cada fala, o motor escreve no stdin uma linha `{"id":"7","voice":"pf_dora","text":"Bom dia, governador.","out":"C:/…/x.tmp.wav"}`.
3. O worker grava o WAV em `out` e responde no stdout com uma destas linhas:
   - `{"id":"7","ok":true,"ms":N}`;
   - `{"id":"7","ok":false,"error":"…"}`.

O worker gera uma fala por vez, porque a CPU é a mesma do jogo. O motor fecha o worker que passa de 30 s numa fala, e a próxima fala abre outro. Se o modelo não carregar em 90 s, o motor também fecha o worker.

Um worker que não sobe (não abre, sai ou passa dos 90 s antes do `ready`) não é tentado de novo a cada fala: a próxima tentativa é depois de 15 s, e a espera dobra a cada falha seguida, até 5 min. Enquanto isso, a fala do Kokoro sai só com legenda. Quando o worker sobe, a espera zera.

Na ponte, a fala do Kokoro chega como `pending`. A legenda sai na hora. O motor devolve `wait_ms`, que diz até quando a ponte deve pedir o áudio de novo. Esse prazo sai da posição da fala na fila e da média de geração, e fica entre 3 e 15 s. Passado isso, o áudio chegaria tarde demais para tocar junto da cena.

## Medição

```
node tools/kokoro/bench.mjs --rounds 3 --oneshot
```

O comando imprime um JSON com estes campos:

| Campo | O que mede | Esperado |
|---|---|---|
| `worker.load_ms` | carga do modelo | 3 a 8 s no Dell |
| `worker.warm` | primeira fala de cada voz | 2 a 5 s cada |
| `worker.lines.p50_ms` e `p95_ms` | uma fala por vez, com o modelo já quente | 2 a 4 s por frase curta; 3,8 a 5 s com o Dell carregado |
| `worker.two_at_once` | duas falas pedidas juntas | a segunda espera a primeira, perto do dobro |
| `oneshot` (com `--oneshot`) | o modo antigo, para comparar | 10 a 22 s com o Dell carregado |

Os números de referência vêm da revisão do PR 118, medidos no Dell carregado pelas suítes.

## Falas de espera (VOZ-02)

O Kokoro nunca gera a fala de espera na hora (a frase existe para esconder a latência, não para criar mais): sem o áudio pré-gerado, a frase é pulada. O `npm run voice:pregen -- --fillers` gera as 109 frases nas três vozes do Kokoro (327 falas, 2 a 4 s cada: uns 11 a 22 minutos, estimativa por esta medição) e nas sete do Piper. Rode só com a voz ligada e o GTA fechado. Ver `docs/adr/0017-fala-de-espera.md`.

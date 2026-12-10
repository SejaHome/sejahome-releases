# Stacks Compose do produto

Este documento descreve o manifesto de produto `release/stacks.yaml`, a
validação de `src/stack-product.ts` e o fluxo opt-in de stacks. Ele é separado
do manifesto de release `release.yaml` e não cria catálogo, deploy nem operação
de host; a documentação não altera workflow.

## Separação entre release e stacks

| Arquivo | Papel | Fonte de |
| --- | --- | --- |
| `release.yaml` | Publicação de uma versão do produto. | Versão, estado, aprovação e **um** digest por publicação. |
| `release/stacks.yaml` | Declaração dos stacks Compose do produto. | IDs, arquivos Compose, ambiente e nomes de projeto. |

O digest continua apenas em `release.yaml`. No fluxo opt-in, esse digest único
cobre o arquivo bundle inteiro e o workflow confere o sha256 do arquivo. O
manifesto de stacks não declara `digest`, `image`, `artifacts` nem conteúdo de
ambiente; a ligação entre release e stacks pertence ao fluxo opt-in.

## Formato

`release/stacks.yaml` usa `schema: 1` e a lista `stacks`. Os campos de cada
entrada seguem o catálogo do `stackctl` em `dev` no commit `25c8590`.

```yaml
schema: 1
files:
  - source: files/mkdocs.yml
    target: docs-public/mkdocs.yml
  - source: files/docs
    target: docs-public/docs
stacks:
  - id: alpha
    compose: stacks/alpha/compose.yaml
    env: stacks/alpha/app.env
    project: alpha
    enabled: true
  - id: beta
    compose: stacks/beta/compose.yaml
    enabled: false
```

`files` é opcional: valida as origens e destinos e publica o conteúdo declarado
em `volumes/<target>` antes do apply, preservando arquivos locais não
gerenciados e mesclando árvores de forma aditiva (arquivos removidos do produto
continuam publicados). Quando o destino já existe, exige `backup-dir` tomado
antes da publicação. `source` é o caminho dentro do artefato; `target` é
relativo à raiz `volumes/` do produto. A ordem é backup → validação →
publicação → `up` → verificação → Compose → metadado → catálogo.

| Campo | Obrigatório | Regra |
| --- | --- | --- |
| `schema` | sim | Constante `1`. |
| `stacks` | sim | Lista; `stacks: []` é um manifesto vazio válido. |
| `id` | sim | Único, `^[a-z][a-z0-9-]*$`, igual ao `id` do catálogo. |
| `compose` | sim | Caminho relativo do Compose dentro do artefato. |
| `env` | não | Caminho relativo opcional do arquivo de ambiente dentro do artefato. |
| `project` | não | Nome Compose explícito, `^[a-z0-9][a-z0-9_-]*$`; o padrão é o `id`. |
| `enabled` | não | Booleano; o padrão é `true`. |

O nome Compose efetivo (`project` explícito ou o `id`) precisa ser único entre
todos os stacks, inclusive quando um `project` explícito colide com o padrão de
outro `id`. Nomes repetidos compartilhariam containers e quebrariam o
isolamento, como no catálogo do `stackctl`. Chaves desconhecidas, campos
duplicados na mesma entrada e valores fora do formato recusam o manifesto
inteiro.

## Caminhos do artefato

`compose` e `env` apontam para dentro do artefato de release. Eles não são
caminhos do host e não precisam existir na máquina que valida o manifesto.

- Use caminho relativo, com `/` como separador.
- Não use caminho absoluto, letra de unidade, `\` ou barra inicial.
- Não use segmento vazio, `.` ou `..`; travessia é recusada.
- Use apenas letras, dígitos, `.`, `_` e `-`, separados por `/`.
- Não use espaço, caractere de controle, `:`, `=` ou aspas no caminho.

O catálogo do `stackctl` usa caminhos absolutos de arquivos existentes. A
conversão de `release/stacks.yaml` para esse catálogo, incluindo a resolução do
diretório do artefato, pertence ao fluxo opt-in; o recorte do manifesto não gera
nem escreve catálogo.

## Sem segredos no manifesto

O manifesto contém referências, não valores. `env` é um caminho de arquivo; um
mapa inline de variáveis, um bloco `secrets`, uma credencial, uma chave privada
ou uma URL com usuário e senha são recusados. A validação também procura padrões
de credencial nos valores textuais, mas não lê o Compose nem o arquivo de
ambiente referenciado.

O conteúdo de `env` pertence ao artefato e ao ambiente de execução, nunca a este
manifesto, a log, a evidência ou a fixture.

## Relação com o `stackctl`

O catálogo do `stackctl` (`stacks.yaml` do diretório configurado) continua sendo
um arquivo separado, com:

```yaml
stacks:
  - id: alpha
    compose: /caminho/absoluto/do/artefato/stacks/alpha/compose.yaml
    env: /caminho/absoluto/do/artefato/stacks/alpha/app.env
    project: alpha
    enabled: true
```

| Manifesto de produto | Catálogo `stackctl` |
| --- | --- |
| `schema: 1` | Não existe; o catálogo lê somente `stacks:`. |
| `id` | `id` |
| `compose` relativo ao artefato | `compose` absoluto de arquivo existente |
| `env` relativo opcional | `env` absoluto opcional de arquivo existente |
| `project` | `project` |
| `enabled` | `enabled` |
| Nenhum digest | Nenhum digest |

Essa leitura foi alinhada ao `stackctl` `dev` `25c8590`: mesmos nomes de campo,
mesmo formato de `id` e `project`, `enabled` com padrão `true`, `env` opcional e
nome Compose efetivo único. O manifesto de produto não é lido pelo `stackctl`;
a geração do catálogo absoluto fica fora deste recorte.

## Validação local

O módulo exporta `validateStackProduct`, `loadStackProductFile`,
`effectiveProjectName` e `StackProductValidationError`:

```ts
import { loadStackProductFile } from './src/stack-product.js';

const manifest = loadStackProductFile('release/stacks.yaml');
```

A prova focal é:

```bash
pnpm exec tsx --test tests/stack-product.spec.ts
pnpm lint
pnpm test
```

O recorte do manifesto de produto não adiciona subcomando à CLI, não altera
`src/index.ts`, não muda a tag `v1` e não publica nem faz deploy. O workflow de
stacks existe separadamente e é descrito abaixo.

## Fluxo opt-in de stacks

Esta seção separa o estado atual do plano aprovado do fluxo opt-in que aplica
`release/stacks.yaml`. O `release.yaml` continua sendo a única fonte de versão e
digest; o manifesto de stacks é o já aprovado. A entrega desta revisão é
documental: não altera workflow, código, ref, tag, catálogo ou host.

### Estado atual

- `.github/workflows/stack-deploy.yml` existe, é somente `workflow_call` e hoje
  executa apenas `mode: check`. A pré-checagem recusa `mode: apply` porque o
  runner oficial (LXC 6090) não é o host de destino e a interface atual não
  prova que o job roda nele.
- `scripts/stack-install.sh` concentra uma única chamada de efeito: valida,
  extrai, renderiza, coleta, compara e, no código, aplica, verifica e grava o
  catálogo. O lock atual é `scripts/stack-target-lock.sh` sobre um caminho
  absoluto `RELEASE_LOCK` do host que executa o job.
- Os helpers `scripts/stack-target-*.sh`, `.mjs` e `.py` e a CLI de preflight
  existem. `tests/stack-install.spec.ts` cobre `check` e `apply` em fixture; não
  há prova em destino real nem execução de `apply` pelo workflow.
- Entradas atuais: `environment`, `manifest`, `stacks`, `version`,
  `expected-digest`, `bundle`, `mode`, `lock`, `catalog`, `config-root`,
  `parent`, `assigned-ids`, `runs-on`, `target-ref`, `platform-ref`,
  `runner-lock-root` e `runner-lock-destination` (as duas últimas opt-in,
  vazias por padrão).
- `release-deploy.yml`, `release-validate.yml`, `self-test.yml`, a tag `v1`, o
  padrão `platform-ref: v1` e o fluxo servido por `v1`, incluindo AYHA,
  permanecem intocados.

### Lock persistente nesta revisão

O par de steps `Adquirir lock persistente do runner` e `Liberar lock
persistente do runner` usa `scripts/stack-runner-lock.sh` do `platform-ref`. É
opt-in e só roda quando o chamador informa, juntos:

- `runner-lock-root`: diretório absoluto **já provisionado** na raiz
  compartilhada do runner 6090, fora do checkout isolado do job. O workflow não
  cria a pasta e não contém caminho interno; vazio desabilita os dois steps.
- `runner-lock-destination`: ID canônico do destino, com a mesma validação do
  script (minúsculas, dígitos, ponto, hífen e sublinhado, começando por letra ou
  dígito, até 128 caracteres, sem `..`).

Com os dois vazios, `check`/`test` seguem como antes, sem lock novo e sem
infraestrutura. A aquisição ocorre depois da validação e antes da execução do
instalador; a liberação usa `if: always()`, mas só o run que adquiriu (dono
`repositório/run_id/tentativa`) e o comprovante exclusivo liberam. Lock
existente significa ocupado: a execução falha antes de qualquer efeito e o
órfão não é removido automaticamente.

Limite desta etapa: o workflow não prova que o job roda no 6090 nem que a pasta
pertence à raiz compartilhada; ele só verifica que a pasta existe, não é
symlink, é gravável e está fora do checkout do job. O ID canônico é declarado
pelo chamador, não derivado de inventário. `apply` continua bloqueado.

### Plano aprovado

O plano substitui a aplicação remota monolítica por steps nativos do GitHub.
Cada fase é um step com uma responsabilidade, e o lock deixa de ser um arquivo
local do job para ser um lock persistente e atômico mantido no 6090, com escopo
no ID canônico do destino e dono no repositório/run. O plano ainda não está
implementado; nomes de script, transporte e detalhes de fiação ficam para a
tarefa de implementação.

### Legado e opt-in

- Produto sem stacks continua no `release-deploy.yml`, com os cinco scripts e a
  ordem `preflight.sh -> prepare.sh -> deploy.sh -> verify.sh`. Não precisa de
  `release/stacks.yaml` e não recebe entrada nova.
- `release-deploy.yml`, `release-validate.yml`, `self-test.yml`, a tag `v1`, o
  padrão `platform-ref: v1` e os scripts do adaptador não mudam. O fluxo legado
  servido por `v1`, incluindo AYHA, permanece intocado. Nenhuma entrada `stacks`,
  `mode`, `lock` ou `catalog` é acrescentada a eles.
- O fluxo novo é opt-in, exige SHA completo de `platform-ref` (nunca `v1`, `dev`
  ou tag), e o produto fixa workflow e `platform-ref` no mesmo commit. Criar e
  promover esse ref é decisão de publicação separada.
- Sem Compose, o caminho normal de publicação não muda. Com Compose sem porta
  publicada no host, o fluxo novo continua sem comparação de portas, mas mantém
  validação, lock, preparação, aplicação e catálogo quando aplicáveis.
- O plano não altera o comportamento do fluxo `v1` nem de AYHA e não promete
  proteção contra eles; a separação é de escopo, não de exclusão.

### Superfície única

| Item | Situação |
| --- | --- |
| `.github/workflows/stack-deploy.yml` | Existe; somente `workflow_call`; hoje só `check`. |
| `scripts/stack-install.sh` | Existe; chamada única atual de check/apply. O plano a substitui por steps. |
| `scripts/stack-target-lock.sh` | Existe; lock local do job. Não é o mecanismo de lock do plano. |
| `scripts/stack-target-*.sh`, `.mjs`, `.py`, `cli/stack-preflight.ts`, `src/stack-ports.ts`, `src/stack-product.ts` | Existem; peças reutilizáveis, com fiação a ajustar. |
| `release-deploy.yml`, `release-validate.yml`, `self-test.yml`, tag `v1` | Intocados. |

O plano não tem um entrypoint monolítico de produto. O workflow chama peças
versionadas da plataforma em steps separados; `stack-install.sh` e o lock local
do desenho atual não são o contrato do fluxo novo. O produto entrega apenas
`release/stacks.yaml`, os Compose e os arquivos de ambiente como dados; não
fornece código que executa a ordem, não substitui os steps e não pula a
checagem. Não existe `release/adapter/stack.sh`, entrada `adapter-path`, hook de
produto ou comando vindo do manifesto.

A CLI (`release-platform`, `stack-preflight`) continua pura: lê arquivos e
responde, sem Docker, SSH, host ou deploy. Preparação, coleta, aplicação e
verificação são steps de efeito e usam apenas as peças versionadas e o destino
declarado.

### Entradas e pré-checagem

As entradas abaixo são as do plano; além delas, esta revisão acrescenta apenas o
par opt-in de lock descrito acima:

| Nome | Obrigatório | Padrão | Papel |
| --- | --- | --- | --- |
| `environment` | sim | - | `qa`, `production` ou `test` (só fixture). |
| `manifest` | sim | - | `release.yaml` relativo ao checkout ou absoluto fora do workspace (manifesto gerado pela publicação). |
| `stacks` | sim | - | `release/stacks.yaml` relativo ao checkout ou absoluto fora do workspace (registro gerado pela publicação). |
| `version` | sim | - | Versão do release; conferida com o manifesto. |
| `expected-digest` | sim | - | Digest `sha256:` único e esperado. |
| `bundle` | sim | - | Arquivo bundle absoluto no runner 6090, fora do workspace; o sha256 do arquivo é o digest conferido. |
| `mode` | não | `check` | `check` ou `apply`; `apply` continua bloqueado até a prova de destino. |
| `catalog` | não | vazio | Caminho absoluto no destino; vazio não escreve; só em `apply`. |
| `config-root` | não | vazio | Diretório absoluto da configuração real no destino; necessário quando há `env`. |
| `parent` | não | vazio | Diretório pai privado da extração no destino; só em `apply`. |
| `assigned-ids` | não | vazio | JSON array de IDs atribuídos pelo provisionamento confiável; só em `apply`. |
| `runs-on` | não | `["ubuntu-latest"]` | Runner do job, em JSON; o padrão só é aceito com `test`. |
| `target-ref` | não | SHA do evento | Ref do chamador usado no checkout. |
| `platform-ref` | sim | - | SHA completo de 40 hex; nunca `v1`, `dev` ou tag. |

`bundle` é absoluto no runner 6090 e fora do workspace. `catalog`, `config-root`
e `parent` são caminhos absolutos do destino, não do runner: o step de
preparação os valida no destino antes de extrair ou escrever. `catalog` só é
aceito em `apply`; em `check` precisa vir vazio. `platform-ref` não tem padrão
`v1`. No plano, o `lock` deixa de ser entrada: o step de lock deriva o ID
canônico do destino e adquire o lock no 6090; nesta revisão a entrada `lock`
legada permanece intacta e o lock persistente é opt-in.

`manifest` e `stacks` aceitam caminho absoluto como exceção operacional: o
registro gerado pela publicação fica fora do workspace do chamador e não
precisa ser commitado. Nesse caso o arquivo precisa ser regular, legível, não
symlink e fora do workspace; caminho relativo mantém a resolução no checkout.
O manifesto gerado não substitui o manifesto do produto: `distribution.yaml`
continua versionado e o conteúdo autoritativo do bundle não muda.

Saídas, preenchidas somente com resultado válido e `ok: true`: `status` (`ok`),
`version`, `digest`, `mode`, `stacks`, `enabled`, `publications` (quantidade de
portas de host conferidas; `0` sem publicação) e `catalog` (caminho escrito ou
vazio). Falha não produz saída de sucesso. O `$GITHUB_STEP_SUMMARY` e o log
mostram ambiente, versão, digest, modo, IDs, quantidade de publicações e caminho
do catálogo; nunca o JSON do Compose, o conteúdo de `env` ou o inventário bruto.

Antes de adquirir o lock, o workflow confere, sem Docker, SSH ou mutação de
host:

1. `environment`, `mode` e o JSON de `runs-on`. Fora de `test`, o runner
   hospedado padrão é recusado; o destino é um alvo declarado.
2. `platform-ref` como SHA completo; o checkout da plataforma no mesmo commit;
   `manifest` e `stacks` presentes e legíveis, sem symlink; caminhos absolutos
   precisam ficar fora do workspace, enquanto relativos continuam no checkout.
3. Manifesto válido e versão igual a `version`; um único digest distinto em
   `artifacts[].digest`, igual a `expected-digest`.
4. `bundle` absoluto, fora do workspace, arquivo regular e legível; o sha256 do
   arquivo confere com `expected-digest` antes de transferir, extrair ou ler
   qualquer entrada. O `artifact verify` por arquivo do fluxo legado não é usado
   como prova do bundle novo.
5. Caminhos do destino (`catalog`, `config-root`, `parent`) com forma absoluta,
   fora do workspace e sem segmento de travessia; `catalog` somente em `apply`.
   Existência, tipo e symlink são conferidos no destino pelo step 3, já sob o
   lock; `config-root` é exigido quando algum stack declara `env`.
6. ID canônico do destino derivado de `environment` e do alvo declarado, nunca
   do caminho do workspace nem apenas do label do runner.
7. Caminho absoluto do resultado, criado pela plataforma fora do workspace.

Essa pré-checagem é somente leitura e não toca o destino.

### Bundle, digest e staging

No fluxo opt-in, um único digest `sha256:` cobre o bundle inteiro. Compose, o
manifesto de stacks e os demais arquivos versionados viajam dentro do arquivo
bundle. O `env` declarado no manifesto continua sendo um arquivo versionado do
bundle; o `.env` real do destino e os profiles locais ficam fora do bundle e não
entram no digest.

- O digest é conferido no 6090 e reconferido no destino antes de extrair ou ler
  qualquer entrada. Bundle ausente, não regular, ilegível ou com sha256 diferente
  de `expected-digest` encerra antes do staging, da renderização e de qualquer
  leitura de conteúdo.
- A extração ocorre em uma árvore privada no destino: diretório absoluto, fora
  do workspace, criado com permissão restrita. Em `check`, a árvore é
  descartável. Em `apply`, render e aplicação usam a mesma árvore em caminho
  estável; ela é mantida enquanto referenciada pelo stack ou catálogo. Nada é
  extraído sobre o checkout, o bundle original ou o catálogo.
- A extração recusa travessia (`..` ou caminho absoluto), link simbólico ou
  físico, entrada que não seja arquivo regular ou diretório, nome duplicado e
  normalização ambígua. Ambiguidade não é resolvida por "último vence".
- A unidade verificada é a fonte dos arquivos versionados usados no render e no
  apply. O `--env-file` real vem da configuração do destino; não há reextração,
  leitura do bundle original nem mistura com o workspace entre check e apply.
- Os comandos e scripts usados em preparar, coletar, aplicar e verificar são
  temporários e versionados no `platform-ref`, copiados para a árvore privada e
  removidos pela limpeza. Eles não vêm do manifesto e não executam comando
  arbitrário do produto.
- `.env` real do destino e profiles efetivos (`COMPOSE_PROFILES` ou equivalente
  local) são preservados; o bundle nunca os sobrescreve. A resolução do `env`
  ocorre sob `config-root` com `realpath`, recusa link que escape e não copia o
  conteúdo para o runner nem para log, resultado ou summary. A mesma seleção e
  validação de ambiente e profiles é refeita antes do `up`; divergência falha
  antes de aplicar.
- Depois da aplicação, a verificação final confirma o estado efetivo a partir da
  mesma unidade verificada; só então o catálogo é escrito.

### Steps e ordem

O lock é adquirido antes de preparar o destino e liberado no fim. A ordem é do
workflow, não do produto; nenhum script ou hook de produto é chamado entre as
fases.

| # | Step | Papel |
| --- | --- | --- |
| 1 | Validar | Pré-checagem sem efeito no destino: entradas, manifesto, versão, digest único e sha256 do bundle. |
| 2 | Adquirir lock | Lock atômico e persistente no 6090 por ID canônico do destino; devolve comprovante exclusivo. |
| 3 | Preparar no destino | Árvore privada, reconferência do bundle, extração, resolução do env/profiles reais e render. |
| 4 | Coletar | Somente com publicação de host: comandos e scripts temporários versionados coletam `ss` e Docker e normalizam. |
| 5 | Comparar | Preflight puro sobre o lote completo e o inventário; lista todos os conflitos. |
| 6 | Aplicar no destino | Somente em `apply`: valida origens/destinos de `files` e publica em `volumes/` antes do `up`, depois IDs habilitados, mesmo render/contexto, script temporário versionado. |
| 7 | Verificar | Estado efetivo no destino a partir da mesma unidade. |
| 8 | Atualizar catálogo | Escrita atômica no destino, somente depois da verificação. |
| 9 | Liberar e limpar | `if: always()`: remove temporários e libera o lock com o comprovante, best effort. |

O lock tem estas regras:

- **Chave:** ID canônico do destino, derivado de `environment` e do alvo
  declarado. Não é o caminho do workspace, o label do runner nem o nome do
  stack. Execuções de repositórios diferentes no mesmo destino disputam a mesma
  chave; destinos diferentes não se bloqueiam.
- **Dono:** repositório, `run_id` e tentativa do run, não a chave. O dono fica
  registrado no lock e identifica quem pode liberar.
- **Aquisição atômica:** só um dono por chave. Se já houver dono, o step falha
  imediatamente, antes de preparar o destino, sem esperar e sem executar efeito.
- **Comprovante exclusivo:** a aquisição devolve um comprovante que a liberação
  exige. A liberação não aceita apenas a chave; um run não libera o lock de
  outro. O comprovante não é impresso em log ou summary.
- **Órfão:** lock sem liberação não é removido automaticamente. Não há TTL,
  quebra automática, `steal` nem limpeza por conveniência; o operador decide e
  limpa. Até lá, a próxima execução falha rápido.
- **Persistência:** o lock vive no 6090, não no processo do step, por isso
  permanece entre os steps nativos. Nenhum step readquire a mesma chave.
- **Limpeza:** o step 9 roda com `if: always()`, remove a árvore e os scripts
  temporários quando possível e tenta liberar o lock com o comprovante. Falha de
  limpeza é reportada e não transforma falha de efeito em sucesso; o lock pode
  permanecer e a próxima execução falha rápido.

O step 3 não aplica nada. Ele reconfere o sha256 do bundle no destino, cria a
árvore privada, extrai, resolve o `env` real sob `config-root`, renderiza cada
stack uma vez e valida o render. `enabled: false` também é renderizado e precisa ser
válido; `enabled` decide apenas a aplicação. O render fica na árvore privada e
não vai para log, resultado ou summary. Não há `source` nem `eval` do ambiente.

O step 4 só roda quando o render do step 3 publica porta de host. Se não
publica, não chama `ss` nem Docker e o step 5 compara com inventário vazio;
`expose` é porta interna e não conta. Se publica, os comandos e scripts temporários são copiados
do `platform-ref`, executados e removidos. Fonte ausente, ilegível ou linha não
interpretável é falha, nunca lista vazia.

O step 5 é o preflight puro sobre o lote completo e o inventário. Código
diferente de `0` encerra antes de qualquer escrita ou aplicação. Não existe
`--force`, `--skip-check`, exceção por dono, bind ou projeto, nem bypass para
configuração inválida.

Em `mode: check`, o step 5 aprovado encerra com resultado `ok: true`, sem
catálogo, e o job sai com `0`. Em `mode: apply`, o step 6 reconfere que o render
efetivo é o mesmo usado na comparação; se profiles, ambiente, projeto ou
arquivos mudaram, falha antes de aplicar. Em seguida, ainda antes do `up,`
valida origens e destinos de `files` (recusa origem inexistente, symlink na
origem ou em qualquer componente do destino e tipo divergente) e publica o
conteúdo declarado em `volumes/<target>`, mesclando de forma aditiva; depois
aplica somente os IDs habilitados, na mesma unidade verificada e com os mesmos
argumentos do render. O step 7 verifica o estado final, o Compose verificado é
copiado, o metadado é gravado e só então o step 8 escreve o catálogo, se
configurado. Falha de validação ou publicação antes do `up` não inicia serviço
nem registra sucesso.

Em qualquer falha, o job sai diferente de `0`, registra `ok: false` com códigos
seguros e não escreve o catálogo. Não há rollback automático nem parada
automática para "limpar" porta.

### Portas e conflitos

O inventário é coletado no destino pelo step 4, pela união de listeners nativos
(`ss -H -lntu`, sem `-p` e sem `sudo`) e publicações Docker (`docker ps` +
`docker inspect`, estado do Docker, não o `ss`), deduplicada por
`(hostPort, protocol)`. `owner`, `state` e `hostIp` são informativos e não
isentam conflito. A regra estrita de `src/stack-ports.ts` é a única: mesma porta
de host e mesmo protocolo colidem, inclusive entre stacks, entre bindings e com
o mesmo dono. Conflito com o próprio stack também bloqueia; não há isenção nem
parada automática. As duas fontes só são obrigatórias quando há publicação de
host.

Em falha de portas, o preflight devolve **todos** os conflitos do lote em uma
única execução, sem parar no primeiro. O resultado, o log e o summary listam
cada conflito; cada item de `blockers` traz `code` (`destination-conflict` ou
`duplicate-publication`), `hostPort`, `protocol`, `requestedBy` (lista de
`{stack, service}` com todos os solicitantes) e `occupants` (lista de
`{owner, state}`; vazia quando o conflito é no mesmo lote). Exemplo: `{ "code":
"destination-conflict", "hostPort": 8080, "protocol": "tcp", "requestedBy":
[{"stack": "alpha", "service": "web"}], "occupants": [{"owner": "legacy-web",
"state": "occupied"}] }`.

Nenhuma mensagem inclui valor de `env`, conteúdo de Compose, `docker inspect`
bruto ou segredo; apenas porta, protocolo, stack, serviço e dono/estado
normalizados. O job sai diferente de `0`, não aplica e não escreve catálogo.

### Catálogo

O único escritor do catálogo é o step 8 do fluxo novo, no caminho de `apply`;
nenhum outro step escreve, cria ou apaga catálogo.

- O caminho é injetado em `RELEASE_STACK_CATALOG` no destino; vazio significa
  não escrever. Não há caminho padrão nem descoberta pelo diretório corrente.
- A escrita ocorre somente depois de bundle conferido, comparação aprovada,
  aplicação concluída e verificação final bem-sucedida. É atômica (temporário no
  mesmo diretório, depois rename) e idempotente; falha antes do sucesso deixa o
  catálogo anterior intacto. Somente IDs habilitados e aplicados com sucesso são
  atualizados, entradas vizinhas e campos locais são preservados, e ausência no
  manifesto não autoriza remover entrada.
- O catálogo aponta para caminhos absolutos que precisam continuar existindo. O
  bundle fica em local estável no destino, não em diretório efêmero de checkout.
  A plataforma exige absoluto e fora do workspace, mas não consegue exigir
  persistência. Falha de escrita depois de uma aplicação bem-sucedida falha o
  job; não há rollback, o catálogo antigo permanece e a próxima aplicação
  aprovada o reconcilia.

### Checks customizados

O fluxo legado já tem adaptação de preflight e não muda. O fluxo novo não lê
comando, script ou hook do manifesto e não adota hook agora; checks customizados
ficam fora deste recorte. Uma integração posterior só é aceitável se for trivial
e segura, sem executar conteúdo arbitrário do produto. Qualquer check
customizado só pode acrescentar bloqueio; nunca contorna a comparação de portas,
o lock, o digest, o preflight ou o catálogo. Não existe flag de bypass.

### Falhas fail-closed

| Condição | Efeito |
| --- | --- |
| Entrada inválida, ambiente, modo ou runner proibido | Falha na pré-checagem; nenhum efeito no destino. |
| Lock ocupado, serviço indisponível ou comprovante inválido | Falha antes de preparar; destino não é tocado; órfão não é removido. |
| Manifesto inválido, versão divergente, digest múltiplo ou diferente | Falha antes de transferir ou extrair. |
| Bundle ausente, não regular, ilegível ou sha256 divergente no 6090 | Falha antes da transferência; nada é preparado. |
| Bundle alterado ou sha256 divergente no destino | Falha antes da extração e da aplicação; nada é aplicado. |
| Travessia, link, duplicata ou entrada ambígua no bundle | Recusa antes da renderização; nada é lido, aplicado ou catalogado. |
| Render ausente, extra, duplicado ou inválido | Bloqueio; nada é aplicado, mesmo sem portas de host. |
| `env` ou profiles divergentes entre preparação e aplicação | Falha antes do `up`; nada é aplicado. |
| Publicação de host e `ss`/Docker indisponível ou saída não interpretável | Falha; inventário não é presumido vazio. |
| Porta de host ocupada, inclusive pelo próprio stack | Todos os conflitos são listados; nada é aplicado; catálogo não é escrito. |
| Falha de apply ou de verificação final | Job falha; catálogo não é escrito; sem rollback. |
| Resultado ausente, inválido ou divergente | Job falha mesmo com saída `0` do step. |
| Falha de escrita do catálogo | Job falha; catálogo anterior intacto. |
| Falha de limpeza ou de liberação do lock | Reportada; não converte falha em sucesso; temporários ou lock podem permanecer e a próxima execução falha rápido. |

Nenhum step de efeito usa `continue-on-error`, `|| true` ou flag de bypass. A
única tolerância é o step 9, que roda com `if: always()` e reporta falha de
limpeza sem mascarar o status dos steps de efeito. Sem porta de host, a
validação, o lock, a preparação, a aplicação, a verificação e o catálogo
continuam obrigatórios em `apply`; só a comparação de portas deixa de existir.

### Limites e prova

A plataforma exige a forma dos steps (lock antes de preparar, um comprovante
exclusivo, `apply` sempre refaz a comparação e não aceita aprovação de uma
chamada anterior), as entradas, a versão, o digest único, o bundle conferido, os
caminhos injetados no destino, a propagação de falha, o resultado JSON validado
e a escrita de catálogo somente pelo step 8. O produto não pode substituir a
ordem nem fornecer comando ou hook de manifesto.

A plataforma não prova que o host não foi alterado por outro processo, não
serializa trabalho fora do lock, não impede `release-deploy.yml@v1`, execução
manual de Compose, operador ou manutenção, não consulta Registry e não desfaz
aplicação. O lock só evita sobreposição entre execuções do fluxo novo no mesmo
destino; ele não é proteção contra o fluxo antigo nem contra uso manual. Também
não há prova de integridade do 6090 ou do serviço de lock; perder o estado do
lock não autoriza remover órfão automaticamente.

A prova da implementação futura usa somente fixture, sem produto real, Docker de
produto, SSH ou host externo. O nome de exemplo é `exemplo`.

A fixture futura em `fixtures/stack-workflow/` (ainda inexistente neste
repositório e criada pela tarefa de implementação) deverá conter `release.yaml`,
`stacks.yaml`, `bundle.tar` com os arquivos versionados, `render/alpha.json`,
`render/beta.json`, `ss.txt`, `docker.json`, `expected/catalog.yaml`, um `.env`
local fora do bundle e um acesso simulado ao destino. Ela injeta executáveis
simulados de `compose`, `ss` e `docker` no `PATH` e executa as peças versionadas
reais dos steps, não um adaptador de produto. Ela prova a fiação e a ordem.

1. `check` com bundle, digest e portas livres: preflight `ok`, resultado válido,
   sem marcador de apply e sem catálogo. `apply` nas mesmas condições grava
   marcador e catálogo com o ID autorizado, preserva entrada vizinha e é
   idempotente na segunda execução.
2. Compose sem `ports` de host (só `expose`), com `ss` e Docker simulados como
   falha: `check` e `apply` seguem sem comparação de portas, mantendo validação,
   lock, preparação, aplicação e catálogo; `ports` inválido continua bloqueando.
3. Pré-checagem recusa digest divergente, bundle ausente ou não regular, digest
   múltiplo, versão divergente, `mode` inválido, `catalog` em `check`, ID de
   destino inválido, catálogo dentro do workspace e runner hospedado fora de
   `test`; sem marcador, sem catálogo e sem preparar o destino.
4. Lock: segunda aquisição concorrente falha antes de preparar; preparação e
   marcador ausentes. Órfão não é removido automaticamente; liberação com
   comprovante de outro run falha; a limpeza roda mesmo após falha sem mascarar
   o status.
5. Render ausente, extra ou duplicado; conflito com listener nativo; conflito
   com publicação só visível no Docker; conflito no mesmo lote; conflito com o
   próprio stack: preflight bloqueia, sem marcador e sem catálogo.
6. **Múltiplos conflitos**: fixture com dois conflitos independentes (por
   exemplo, `8080/tcp` contra listener nativo e `9090/udp` contra publicação
   Docker). O mesmo retorno traz os dois bloqueios, cada um com porta,
   protocolo, solicitante e ocupante ou indicação de mesmo lote; o exit é
   diferente de `0`; não há marcador nem catálogo; log e summary não contêm o
   valor de ambiente marcado na fixture.
7. Fonte `ss` ou Docker simulada como falha com publicação de host: job falha;
   nenhuma porta é presumida livre.
8. Resultado ausente, JSON inválido, `ok: false`, digest ou versão divergente:
   job falha; nenhuma saída de sucesso.
9. Catálogo: falha de check e falha de verificação deixam o arquivo byte a byte
   igual; sucesso preserva vizinhos e não remove ID ausente do manifesto.
10. Bundle com travessia, link, duplicata ou entrada ambígua: recusa antes de
    ler entradas; a árvore privada e os scripts temporários não permanecem; nada
    é renderizado, aplicado ou catalogado. O `.env` local e os profiles
    efetivos fora do bundle continuam valendo e não são sobrescritos.
11. Persistência do lock: após `apply` bem-sucedido, o step 9 libera; após falha
    forçada, o lock permanece e a execução seguinte falha rápido até intervenção
    do operador, sem remoção automática.

Prova local da camada atual, sem host:

```bash
pnpm lint
pnpm test
pnpm build
pnpm exec tsx --test tests/stack-preflight.spec.ts
pnpm exec tsx --test tests/stack-ports.spec.ts
pnpm exec tsx --test tests/stack-target-lock.spec.ts
```

A prova de YAML é o `actionlint` remoto do job `contract`, e o deploy seco é
`workflow_dispatch` com `environment: test`, como no `dry-deploy` atual. O
workflow novo não roda em `push`, não usa `dev` como ref de produto e não é
adicionado ao `self-test.yml` por este recorte.

A prova desta entrega documental é `git diff --check` e a leitura dos pontos
alterados; nenhum workflow, código, ref ou tag é alterado e nenhum host ou
sandbox é acessado. A tag `v1`, o padrão `platform-ref: v1` e o fluxo AYHA
permanecem intocados.

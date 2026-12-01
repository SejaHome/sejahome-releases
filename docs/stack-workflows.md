# Stacks Compose do produto

Este documento descreve o manifesto de produto `release/stacks.yaml` e a
validação de `src/stack-product.ts`. Ele é separado do manifesto de release
`release.yaml` e não cria workflow, catálogo, deploy nem operação de host.

## Separação entre release e stacks

| Arquivo | Papel | Fonte de |
| --- | --- | --- |
| `release.yaml` | Publicação de uma versão do produto. | Versão, estado, aprovação e **um** digest por publicação. |
| `release/stacks.yaml` | Declaração dos stacks Compose do produto. | IDs, arquivos Compose, ambiente e nomes de projeto. |

O digest continua apenas em `release.yaml`. No fluxo opt-in, esse digest único
cobre o arquivo bundle inteiro. O manifesto de stacks não declara `digest`,
`image`, `artifacts` nem conteúdo de ambiente; a conferência de digest fica para
a integração futura que ligar release e stacks.

## Formato

`release/stacks.yaml` usa `schema: 1` e a lista `stacks`. Os campos de cada
entrada seguem o catálogo do `stackctl` em `dev` no commit `25c8590`.

```yaml
schema: 1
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
diretório do artefato, é responsabilidade da integração futura; este recorte não
gera nem escreve catálogo.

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

Este recorte não adiciona subcomando à CLI, não altera `src/index.ts`, não cria
workflow, não muda a tag `v1` e não publica nem faz deploy.

## Fluxo opt-in de stacks

Esta seção é aditiva e fecha o contrato do fluxo opt-in que aplica
`release/stacks.yaml`. O `release.yaml` continua sendo a única fonte de versão e
digest; o manifesto de stacks é o já aprovado. Nenhum workflow, código, ref, tag
ou catálogo é criado nesta entrega: a superfície abaixo é implementada e provada
em tarefa própria.

### Legado e opt-in

- Produto sem stacks continua no `release-deploy.yml`, com os cinco scripts e a
  ordem `preflight.sh -> prepare.sh -> deploy.sh -> verify.sh`. Não precisa de
  `release/stacks.yaml` e não recebe entrada nova.
- `release-deploy.yml`, `release-validate.yml`, `self-test.yml`, a tag `v1`, o
  padrão `platform-ref: v1` e os scripts do adaptador não mudam. O fluxo legado
  servido por `v1`, incluindo AYHA, permanece intocado. Nenhuma entrada `stacks`,
  `mode`, `lock` ou `catalog` é acrescentada a eles.
- O fluxo novo é opt-in, exige um ref estável novo (ou SHA), nunca `v1` ou
  `dev`, e o produto fixa workflow e `platform-ref` no mesmo commit. Criar e
  promover esse ref é decisão de publicação separada.
- Sem Compose, o caminho normal de publicação não muda. Com Compose sem porta
  publicada no host, o fluxo novo continua sem comparação de portas, mas mantém
  validação, lock, aplicação e catálogo quando aplicáveis.

### Superfície única

| Item | Situação |
| --- | --- |
| `.github/workflows/stack-deploy.yml` (nome proposto) | Novo; somente `workflow_call`. |
| `scripts/stack-install.sh` (nome proposto) | Novo; instalador comum da plataforma, no mesmo ref do workflow. |
| `release/stacks.yaml` | Já aprovado; lido como dado. |
| `scripts/stack-target-lock.sh`, `cli/stack-preflight.ts`, `src/stack-ports.ts`, `src/stack-product.ts`, `src/manifest.ts` | Reutilizados sem alteração. |
| `release-deploy.yml`, `release-validate.yml`, `self-test.yml`, tag `v1` | Intocados. |

O instalador é código da plataforma, no mesmo ref do workflow, e o único
entrypoint do fluxo. Não existe `release/adapter/stack.sh`, entrada
`adapter-path` nem script de produto no caminho novo. O produto entrega apenas
`release/stacks.yaml`, os Compose e os arquivos de ambiente como dados; não
fornece código que executa a ordem, não substitui o instalador e não pula a
checagem.

O workflow faz checkout, chama o instalador uma vez e valida o resultado. O
instalador é a camada de efeito e só roda a partir do workflow. A CLI
(`release-platform`, `stack-preflight`) continua pura: lê arquivos e responde,
sem Docker, SSH, host ou deploy.

### Entradas, saídas e pré-checagem

As entradas são somente do fluxo novo; nenhuma é acrescentada aos workflows
atuais:

| Nome | Obrigatório | Padrão | Papel |
| --- | --- | --- | --- |
| `environment` | sim | - | `qa`, `production` ou `test` (só fixture). |
| `manifest` | sim | - | `release.yaml` relativo ao checkout do chamador. |
| `stacks` | sim | - | `release/stacks.yaml` relativo ao checkout. |
| `version` | sim | - | Versão do release; conferida com o manifesto. |
| `expected-digest` | sim | - | Digest `sha256:` único e esperado. |
| `bundle` | sim | - | Arquivo bundle único, absoluto no runner, fora do workspace; o sha256 do arquivo é o digest conferido. |
| `mode` | não | `check` | `check` ou `apply`; não existe modo só de aplicação. |
| `lock` | sim | - | Caminho absoluto do lock de host, fora do workspace. |
| `catalog` | não | vazio | Caminho absoluto do catálogo; vazio não escreve. |
| `runs-on` | não | `["ubuntu-latest"]` | Runner do destino, em JSON; o padrão só é aceito com `test`. |
| `target-ref` | não | SHA do evento | Ref do chamador usado no checkout. |
| `platform-ref` | sim | - | Ref do workflow, instalador e CLI; mesmo commit do `uses`. |

`bundle`, `lock` e `catalog` precisam ser absolutos, fora de
`$GITHUB_WORKSPACE` e com o diretório pai existente. `catalog` só é aceito com
`mode: apply`; em `check` precisa vir vazio. `platform-ref` não tem padrão `v1`:
o fluxo novo exige um ref que contenha o instalador e a CLI de stacks.

Saídas, preenchidas somente com resultado válido e `ok: true`: `status`
(`ok`), `version`, `digest`, `mode`, `stacks`, `enabled`, `publications`
(quantidade de portas de host conferidas; `0` sem publicação) e `catalog`
(caminho escrito ou vazio). Falha não produz saída de sucesso. O
`$GITHUB_STEP_SUMMARY` e o log mostram ambiente, versão, digest, modo, IDs,
quantidade de publicações e caminho do catálogo; nunca o JSON do Compose, o
conteúdo de `env` ou o inventário bruto.

Antes de chamar o instalador, o workflow confere, sem Docker, SSH ou mutação de
host:

1. `environment`, `mode` e o JSON de `runs-on`. Fora de `test`, o runner
   hospedado padrão é recusado; o destino é um runner próprio declarado.
2. `bundle`, `lock` e `catalog` absolutos, fora do workspace, com diretório pai
   existente; `catalog` somente em `apply` e sem symlink no caminho.
3. `manifest` e `stacks` presentes no checkout; `$PLATFORM/scripts/stack-install.sh`
   e a CLI de stacks construída e acessível, no mesmo commit do `uses`.
4. Manifesto válido e versão igual a `version`; um único digest distinto em
   `artifacts[].digest`, igual a `expected-digest`.
5. Bundle existe como arquivo regular e legível; o sha256 do arquivo do bundle
   confere com `expected-digest` antes de extrair ou ler qualquer entrada. O
   `artifact verify` por arquivo do fluxo legado não é usado como prova do
   bundle novo.
6. Caminho absoluto do resultado, criado pela plataforma fora do workspace.

### Bundle, digest e staging

No fluxo opt-in, um único digest `sha256:` cobre o bundle inteiro. Compose, o
manifesto de stacks e os demais arquivos versionados viajam dentro do arquivo
bundle. O `env` declarado no manifesto continua sendo um arquivo versionado do
bundle; o `.env` real do host e os profiles locais ficam fora do bundle e não
entram no digest.

- O digest é conferido no arquivo do bundle antes de extrair ou ler qualquer
  entrada. Bundle ausente, não regular, ilegível ou com sha256 diferente de
  `expected-digest` encerra antes do staging, da renderização e de qualquer
  leitura de conteúdo.
- A extração ocorre em uma árvore privada: diretório absoluto, fora do workspace,
  criado com permissão restrita. Em `check`, a árvore é descartável. Em `apply`,
  render e aplicação usam a mesma árvore em caminho estável; ela é mantida
  enquanto referenciada pelo stack ou catálogo. Nada é extraído sobre o checkout,
  o bundle original ou o catálogo.
- A extração recusa travessia (`..` ou caminho absoluto), link simbólico ou
  físico, entrada que não seja arquivo regular ou diretório, nome duplicado e
  normalização ambígua. Ambiguidade não é resolvida por "último vence".
- A unidade verificada é a fonte dos arquivos versionados usados no render e
  no apply. O `--env-file` real vem da configuração local; não há reextração, leitura
  do bundle original nem mistura com o workspace entre check e apply.
- `.env` real do host e profiles efetivos (`COMPOSE_PROFILES` ou equivalente
  local) são preservados; o bundle nunca os sobrescreve. A mesma seleção e
  validação de ambiente e profiles usada no render é refeita antes do `up`;
  divergência falha antes de aplicar.
- Depois da aplicação, a verificação final confirma o estado efetivo a partir da
  mesma unidade verificada; só então o catálogo é escrito.

### Chamada única e ordem

A chamada de efeito é um único passo, já sob o lock de host:

```bash
"$PLATFORM/scripts/stack-target-lock.sh" "$LOCK" -- \
  bash "$PLATFORM/scripts/stack-install.sh"
```

O passo usa `set -euo pipefail`, `timeout-minutes: 25`, sem
`continue-on-error`, e o job inteiro tem `timeout-minutes: 30`. O wrapper
adquire o lock antes do callback; `64` (uso inválido), `69` (`flock` ausente) e
`75` (lock ocupado ou não aberto) significam instalador não executado. O lock é
não bloqueante e único por host, compartilhado por todos os stacks e ambientes
daquele host; um lock por ambiente não impediria conflito de porta. O instalador
não readquire o mesmo lock. O lock é consultivo: operador, manutenção e qualquer
outro processo precisam usar o mesmo caminho.

A ordem é do instalador, não do produto; nenhum script ou hook de produto é
chamado entre as etapas.

1. Reconferir, sob o lock, manifesto, stacks, versão, digest único e o sha256
   do arquivo do bundle antes de extrair. Divergência, arquivo ausente ou versão
   diferente de `RELEASE_VERSION` encerram antes da extração e da coleta.
2. Renderizar cada stack declarado, uma vez, a partir do staging verificado, com
   o Compose, o `project` explícito (ou o `id`), o `env` como `--env-file` quando
   declarado e os profiles efetivos do destino (`COMPOSE_PROFILES` ou equivalente
   local).
   `enabled: false` também é renderizado e precisa ser válido; `enabled` decide
   apenas a aplicação. O render é escrito fora do repositório e não vai para
   log, resultado ou summary. O instalador não faz `source` nem `eval` do
   ambiente.
3. Se o lote renderizado não publica nenhuma porta de host, não coletar `ss` nem
   Docker e conferir o lote contra inventário vazio. Sem publicação de host não
   há comparação de portas; `expose` é porta interna e não conta. Se houver ao
   menos uma publicação, coletar as duas fontes e normalizá-las; fonte ausente,
   ilegível ou linha não interpretável é falha, nunca lista vazia.
4. Rodar o preflight puro sobre o lote completo e o inventário:
   `node "$RELEASE_STACK_PREFLIGHT" --stacks "$RELEASE_STACKS" --release
   "$RELEASE_MANIFEST" --digest "$RELEASE_DIGEST" --compose "$RENDER_JSON"
   --destination "$DESTINATION_JSON"`. Código diferente de `0` encerra antes de
   qualquer parada, escrita ou aplicação. Não existe `--force`, `--skip-check`,
   exceção por dono, bind ou projeto, nem bypass para configuração inválida.
5. Em `mode: check`, escrever o resultado com `ok: true`, sem catálogo, e sair
   com `0`.
6. Em `mode: apply`, reconferir que o render efetivo é o mesmo usado no
   preflight; se profiles, ambiente, projeto ou arquivos mudaram, falhar antes
   de aplicar. Aplicar somente os IDs habilitados, na mesma unidade verificada e
   com os mesmos argumentos do render; verificar o estado final; só então
   escrever o catálogo, se configurado, e o resultado.
7. Em qualquer falha, sair diferente de `0`, registrar `ok: false` com códigos
   seguros e não escrever o catálogo. Não há rollback automático nem parada
   automática para "limpar" porta.

### Portas e conflitos

O inventário é a união de listeners nativos (`ss -H -lntu`, sem `-p` e sem
`sudo`) e publicações Docker (`docker ps` + `docker inspect`, estado do Docker,
não o `ss`), deduplicada por `(hostPort, protocol)`. `owner`, `state` e `hostIp`
são informativos e não isentam conflito. A regra estrita de
`src/stack-ports.ts` é a única: mesma porta de host e mesmo protocolo colidem,
inclusive entre stacks, entre bindings e com o mesmo dono. Conflito com o
próprio stack também bloqueia; não há isenção nem parada automática. As duas
fontes só são obrigatórias quando há publicação de host.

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
normalizados. O comando sai diferente de `0`, não aplica e não escreve catálogo.

### Catálogo

O único escritor do catálogo é o instalador, no caminho de `apply`; a plataforma
nunca escreve, cria ou apaga catálogo.

- O caminho é injetado em `RELEASE_STACK_CATALOG`; vazio significa não escrever.
  Não há caminho padrão nem descoberta pelo diretório corrente.
- A escrita ocorre somente depois de bundle conferido, preflight aprovado,
  aplicação concluída e verificação final bem-sucedida. É atômica (temporário no
  mesmo diretório, depois rename) e idempotente; falha antes do sucesso deixa o
  catálogo anterior intacto. Somente IDs habilitados e aplicados com sucesso são
  atualizados, entradas vizinhas e campos locais são preservados, e ausência no
  manifesto não autoriza remover entrada.
- O catálogo aponta para caminhos absolutos que precisam continuar existindo. O
  chamador entrega o bundle em local estável, não em diretório efêmero de
  checkout. A plataforma exige absoluto e fora do workspace, mas não consegue
  exigir persistência. Falha de escrita depois de uma aplicação bem-sucedida
  falha o job; não há rollback, o catálogo antigo permanece e a próxima
  aplicação aprovada o reconcilia.

### Falhas fail-closed

| Condição | Efeito |
| --- | --- |
| Entrada inválida, ambiente, modo ou runner proibido | Falha na pré-checagem; instalador não é chamado. |
| Lock relativo/ausente, `flock` ausente, lock ocupado | `64`, `69` ou `75`; instalador não roda. |
| Manifesto inválido, versão divergente, digest múltiplo ou diferente | Falha antes da aplicação. |
| Bundle ausente, não regular ou digest divergente | Falha antes da extração e da aplicação; nada é aplicado. |
| Bundle alterado depois da pré-checagem | Falha no instalador antes da extração, da coleta e da aplicação. |
| Travessia, link, duplicata ou entrada ambígua no bundle | Recusa antes da renderização; nada é lido, aplicado ou catalogado. |
| Render ausente, extra, duplicado ou inválido | Bloqueio; nada é aplicado, mesmo sem portas de host. |
| Publicação de host e `ss`/Docker indisponível ou saída não interpretável | Falha; inventário não é presumido vazio. |
| Porta de host ocupada, inclusive pelo próprio stack | Todos os conflitos são listados; nada é aplicado; catálogo não é escrito. |
| Falha de apply ou de verificação final | Job falha; catálogo não é escrito; sem rollback. |
| Resultado ausente, inválido ou divergente | Job falha mesmo com saída `0` do instalador. |
| Falha de escrita do catálogo | Job falha; catálogo anterior intacto. |

Nenhum passo usa `continue-on-error`, `|| true` ou flag de bypass. Sem porta de
host, a validação, o lock, a aplicação e o catálogo continuam obrigatórios; só a
comparação de portas deixa de existir.

### Limites e prova

A plataforma exige a forma da chamada (um entrypoint, uma chamada, o mesmo lock
e `apply` sempre refaz o check, sem aceitar aprovação de uma chamada anterior),
as entradas, a versão, o digest único, o
bundle conferido, os caminhos injetados, a propagação de falha, o resultado JSON
validado e a ausência de escrita de catálogo pela plataforma. O instalador é
código da plataforma, então o produto não pode substituir a ordem. A plataforma
não prova que o host não foi alterado por outro processo, não serializa trabalho
fora do lock, não impede um operador de rodar Compose diretamente, não consulta
Registry e não desfaz aplicação.

A prova da implementação futura usa somente fixture, sem produto real, Docker de
produto, SSH ou host externo. O nome de exemplo é `exemplo`.

A fixture futura em `fixtures/stack-workflow/` (ainda inexistente neste
repositório e criada pela tarefa de implementação) deverá conter `release.yaml`,
`stacks.yaml`, `bundle.tar` com os arquivos versionados, `render/alpha.json`,
`render/beta.json`, `ss.txt`, `docker.json`, `expected/catalog.yaml` e um `.env`
local fora do bundle. Ela injeta executáveis simulados de `compose`, `ss` e
`docker` no `PATH` e executa o instalador comum real; prova a fiação e a ordem,
não um adaptador de produto.

1. `check` com bundle, digest e portas livres: preflight `ok`, resultado válido,
   sem marcador de apply e sem catálogo. `apply` nas mesmas condições grava
   marcador e catálogo com o ID autorizado, preserva entrada vizinha e é
   idempotente na segunda execução.
2. Compose sem `ports` de host (só `expose`), com `ss` e Docker simulados como
   falha: `check` e `apply` seguem sem comparação de portas, mantendo validação,
   lock, aplicação e catálogo; `ports` inválido continua bloqueando.
3. Pré-checagem recusa digest divergente, bundle ausente ou não regular, digest
   múltiplo, versão divergente, `mode` inválido, `catalog` em `check`, lock
   relativo, catálogo dentro do workspace e runner hospedado fora de `test`; sem
   marcador nem catálogo.
4. Lock ocupado: segunda chamada sai `75`; instalador e marcador ausentes.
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
    ler entradas; o staging privado não permanece; nada é renderizado, aplicado
    ou catalogado. O `.env` local e os profiles efetivos fora do bundle
    continuam valendo e não são sobrescritos.

Prova local da camada, sem host:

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

# Stacks Compose do produto

Este documento descreve o manifesto de produto `release/stacks.yaml` e a
validação de `src/stack-product.ts`. Ele é separado do manifesto de release
`release.yaml` e não cria workflow, catálogo, deploy nem operação de host.

## Separação entre release e stacks

| Arquivo | Papel | Fonte de |
| --- | --- | --- |
| `release.yaml` | Publicação de uma versão do produto. | Versão, estado, aprovação e **um** digest por publicação. |
| `release/stacks.yaml` | Declaração dos stacks Compose do produto. | IDs, arquivos Compose, ambiente e nomes de projeto. |

O digest continua apenas em `release.yaml`. O manifesto de stacks não declara
`digest`, `image`, `artifacts` nem conteúdo de ambiente; a conferência de digest
fica para a integração futura que ligar release e stacks.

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

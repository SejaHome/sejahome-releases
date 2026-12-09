# Fluxo de distribuição

## Chamadores e lógica compartilhada

O produto mantém `distribution.yaml` na raiz e workflows chamadores mínimos. A lógica compartilhada (contrato, versão, histórico, promoção e transporte condicional) vive neste repositório. O próprio Releases usa o padrão com `validate.yml` (PR) e `release.yml` (qa/main), sem dependência circular: os chamadores executam a CLI/biblioteca local; não chamam um workflow que chame a si mesmo.

Para outro produto standard, o chamador fixa uma revisão estável aprovada de `SejaHome/sejahome-releases` (tag ou SHA) e executa a CLI sobre o checkout do produto. Alterações em `dev` do motor não alcançam consumidores fixados. O `distribution.yaml` do produto é o contexto passado como argumento de `product validate` e `--repo` aponta para o checkout do produto.

## Versionamento e histórico

Todo produto standard possui versionamento e histórico oficial, inclusive os que não distribuem artefatos. A ausência de artefatos não elimina a criação de candidate e final: o conjunto de artefatos pode ser vazio, mas as revisões, a autorização e a promoção continuam registradas no histórico.

## Modalidades

- `standard`: fluxo oficial do Releases. É o foco atual.
- `override`: reservado para o produto controlar seu fluxo. O schema aceita o valor, mas a validação recusa a execução enquanto não houver desenho aprovado; nunca é tratado silenciosamente como standard. Não há motor de composição nesta etapa.

## Chamadores e reutilizáveis

`validate.yml` e `release.yml` são chamadores do produto; `release-validate.yml`, `release-deploy.yml` e `stack-deploy.yml` são reutilizáveis existentes. Nenhum reutilizável chama o chamador do produto, e o Releases não cria dependência circular ao usar seus próprios chamadores.

## Workflows existentes

| Workflow | Papel | Situação |
|---|---|---|
| `validate.yml` | Chamador do próprio produto em PR; testes locais e contrato. | Ativo no padrão. |
| `release.yml` | Chamador do próprio produto em qa/main; hoje valida (tool sem artefatos). | Ativo; publicação central entra com identidades autorizadas. |
| `release-validate.yml` | Reutilizável de validação de manifesto de release/notas. | Legado mantido para consumidores atuais; não é o caminho do novo standard. |
| `release-deploy.yml` | Reutilizável de deploy atual. | Legado mantido até substituição autorizada. |
| `stack-deploy.yml` | Reutilizável de operação de stack. | Mantido para T05/T07; não é publicação de release. |
| `self-test.yml` | Guarda do repositório. | Mantido. |

Não crie um segundo caminho de publicação para o mesmo produto. Consumidores existentes permanecem até a migração validada.

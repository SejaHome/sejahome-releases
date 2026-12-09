# Identidades de histórico e publicação — proposta de autorização

> Estado: **proposta não aplicada**. Nenhum acesso remoto foi feito, nenhuma
> identidade foi criada e nada foi ativado ou publicado.
>
> Base: código em `src/history.ts` e `src/s3-store.ts` na revisão `e663993`
> e o contrato de distribuição (`distribution.yaml`, `src/release-flow.ts`),
> além do workflow `release.yml`.

## 1. Objetivo e limites

Definir a autorização operacional mínima para as identidades que gravam o
histórico oficial de release e indicar, separadamente, o que pertence a uma
futura identidade de publicação de artefatos/Registry.

Esta proposta não define endpoint, bucket, região, host ou nome de produto. Os
valores entre `<...>` são placeholders e dependem de inventário autorizado. O
transporte recebe a configuração do chamador e nunca lê ambiente
(`src/s3-store.ts:1-20`); portanto a identidade não é escolhida pela biblioteca,
e sim pelo job que a invoca.

## 2. Operações que o código realmente executa

O histórico usa apenas leitura e escrita condicional por chave exata
(`ConditionalStore`, `src/history.ts:69-74`).

| Operação | Origem | HTTP efetivo | Pré-condição | Chave |
| --- | --- | --- | --- | --- |
| Ler head | `readHead` (`history.ts:222-226`) | `GET` | nenhuma | `releases-v1/<produto>/head.json` |
| Ler registro | `readRecord`/`verify` (`history.ts:228-235`, `311-330`) | `GET` | nenhuma | `releases-v1/<produto>/records/<digest>.json` |
| Criar registro | `commit` (`history.ts:268`) | `PUT` | `If-None-Match: *` | `records/<digest>.json` |
| Criar head (revisão 1) | `commit` (`history.ts:283`) | `PUT` | `If-None-Match: *` | `head.json` |
| Avançar head | `commit` (`history.ts:282`) | `PUT` | `If-Match: "<etag>"` | `head.json` |

Detalhes verificados em `src/s3-store.ts`:

- `get` trata apenas `404` como ausente; qualquer outro status é erro
  (`s3-store.ts:63-68`).
- `putIfAbsent` envia `if-none-match: *` e trata `412` como `exists`
  (`s3-store.ts:70-75`).
- `putIfMatch` envia `if-match: "<etag>"` e trata `412` como `conflict`
  (`s3-store.ts:77-82`).
- Toda resposta `200` precisa de `ETag` (`s3-store.ts:84-87`).
- Requisições usam path-style `/<bucket>/<chave>`, SigV4 e região padrão
  `us-east-1` (`s3-store.ts:97-133`); o endpoint não aceita credencial, query
  ou fragmento (`s3-store.ts:46-57`).

**Não há** no código: `LIST`, `HEAD`, `DELETE`, `COPY`, multipart, tagging,
ACL, lifecycle, versionamento explícito, object lock ou `GetBucketLocation`.
Também não há leitura de ambiente, STS ou OIDC.

Consequência direta: a policy não deve conceder `s3:ListBucket`,
`s3:DeleteObject` nem ações de administração de bucket. Se o código mudar, esta
proposta precisa ser reavaliada.

## 3. Identidades propostas

Duas identidades de histórico, uma por ambiente, com credenciais e contexto de
execução distintos:

| Identidade | Uso | Ações mínimas | Recurso | Segredo |
| --- | --- | --- | --- | --- |
| `releases-historico-qa` | job de QA (candidate) | `s3:GetObject`, `s3:PutObject` | `arn:aws:s3:::<bucket>/releases-v1/<produto>/*` | secret do ambiente QA |
| `releases-historico-main` | job de MAIN (promoção) | `s3:GetObject`, `s3:PutObject` | idem | secret do ambiente MAIN, com proteção/revisores |
| `releases-artefatos` (futura, condicional) | publicação de artefatos/Registry | **não definido** | **não definido** | separado; nunca reutilizar o do histórico |

Policy mínima (idêntica para QA e MAIN, ver justificativa abaixo):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject"],
      "Resource": ["arn:aws:s3:::<bucket>/releases-v1/<produto>/*"]
    }
  ]
}
```

Sem `s3:ListBucket` e sem `s3:DeleteObject`. O nome do bucket, o endpoint e o
produto devem vir do inventário autorizado, não deste documento.

**Por que QA e MAIN têm a mesma policy:** o fluxo atual usa um único
`HistoryStore` e uma única cadeia por produto (`src/release-flow.ts:41-43`).
O QA grava o candidate e avança o head; o MAIN lê a cadeia inteira
(`verify`) e grava o final no mesmo prefixo (`release-flow.ts:59-90`). As duas
identidades, portanto, precisam das mesmas operações nas mesmas chaves. A
separação é de credencial, auditoria, rotação e ambiente do GitHub — não de
privilégio IAM.

**Pré-requisitos do servidor** (valem para as duas identidades):

- `GET` em chave inexistente retorna `404`, não `403`.
- `PUT` honra `If-None-Match`/`If-Match` e retorna `412` quando a pré-condição
  falha.
- Toda resposta `200` de `GET`/`PUT` traz `ETag`.
- Região SigV4 compatível com `us-east-1` ou ajuste explícito no chamador.

## 4. Política IAM nativa versus garantia por código/servidor

| Garantia | Onde é assegurada | Expressável na policy? |
| --- | --- | --- |
| Não listar objetos | ausência de `s3:ListBucket` | Sim, nativo |
| Não apagar objetos | ausência de `s3:DeleteObject` | Sim, nativo |
| Isolar produto/prefixo | `Resource` com `releases-v1/<produto>/*` | Sim, nativo |
| Restringir bucket/endpoint | configuração entregue pelo chamador | Não é IAM; é configuração |
| Criar registro só se ausente | servidor honra `If-None-Match`; código mapeia `412` | Não; pré-condição HTTP |
| Avançar head só por CAS | servidor honra `If-Match`; código mapeia `412` | Não; pré-condição HTTP |
| Imutabilidade do registro | código nunca reescreve; corrida é rejeitada pelo servidor | Não |
| Conteúdo válido (schema, digest, cadeia, produto) | validação em `history.ts` | Não |
| Só `candidate-published` em QA e `final-published` em MAIN | `ReleaseFlow.candidate` e `ReleaseFlow.promote`; a credencial não distingue `kind` | Não |
| Autorização de promoção (PR/review) | fato externo conferido pelo chamador (`promotion.ts:3-6`); a biblioteca confia no chamador | Não |

Ponto crítico: uma credencial válida pode chamar `HistoryStore.commit` e gravar
qualquer `kind` permitido. A policy não separa "quem publica candidate" de "quem
publica final". Essa barreira só existe no workflow (job e ambiente protegido) e
na disciplina de código. Ela **não** deve ser descrita como garantia IAM.

## 5. Separação QA/MAIN: decisão pendente

Há duas opções, e o código atual só suporta a primeira:

1. **Cadeia única por produto, credenciais separadas** (compatível com o código):
   mesmo bucket/prefixo; QA e MAIN usam segredos distintos, em ambientes
   distintos do GitHub, com revisores em MAIN. O isolamento é operacional, não
   físico.
2. **Buckets separados por ambiente** (exige mudança de código): o MAIN teria de
   ler o candidate do bucket de QA e gravar no seu. Hoje `ReleaseFlow` recebe um
   único `HistoryStore`; apontar MAIN para outro bucket faz `promote` não
   encontrar o candidate. Se essa isolação física for obrigatória, o código
   precisa de desenho e autorização próprios.

Não misture as opções silenciosamente. A escolha precisa ser registrada antes de
criar as identidades.

## 6. Registro/artefatos

Não é aplicável neste momento:

- O motor de fluxo não executa operações de Registry diretamente.
- `distribution.yaml` deste produto não declara artefatos nem destinos.
- `release.yml` apenas valida em `qa` e `main`; não publica.

Quando a publicação for autorizada, ela deve usar identidade distinta da de
histórico, com permissão de push restrita ao repositório/produto e sem acesso ao
bucket de histórico. Endpoint, repositório e escopo não podem ser inventados
aqui; dependem do contrato de publicação ainda inexistente.

## 7. Lacunas que bloqueiam a autorização

1. **Destino do histórico**: endpoint, bucket e região não estão declarados no
   repositório; vêm do chamador. Falta o inventário autorizado.
2. **Semântica de `404` sem `ListBucket`**: MinIO tende a devolver `404`; S3
   clássico pode devolver `403` para chave ausente, o que quebraria `readHead`.
   Validar no servidor escolhido. Não conceder `ListBucket` por antecipação.
3. **Suporte a escrita condicional**: validar `If-None-Match`/`If-Match` e
   `412` no servidor/versão. Sem isso o CAS não funciona.
4. **Separação física QA/MAIN**: exige mudança de código (seção 5).
5. **Credenciais estáticas**: o transporte só aceita `accessKey`/`secretKey`;
   não há OIDC/STS. Credencial temporária exigiria alteração de código.
6. **Sem `delete`**: registro órfão de tentativa interrompida permanece. Coleta
   ou retenção exigiria permissão e procedimento não previstos.
7. **Integração de CI**: nenhum workflow consome o histórico hoje; falta definir
   job, ambiente e entrega de segredo.
8. **Proteção da promoção**: MAIN depende de ambiente protegido/revisores no
   GitHub; IAM não substitui essa aprovação.
9. **Versionamento/object lock do bucket**: não são exigidos pelo código e não
   devem ser apresentados como garantia existente.
10. **Publicação de artefatos/Registry**: contrato e identidade ainda não
    existem (seção 6).

## 8. O que esta proposta não faz

- Não acessa infraestrutura remota.
- Não cria usuário, policy, bucket ou segredo.
- Não ativa workflow, não publica release e não altera `release.yml`.
- Não altera `src/` nem qualquer outro documento.

A aplicação exige autorização explícita e o preenchimento das lacunas acima.

# Identidades de histórico e publicação — proposta de autorização

> Estado: **proposta não aplicada**. Nenhum acesso remoto foi feito, nenhuma
> identidade foi criada e nada foi ativado ou publicado.
>
> Base: código em `src/history.ts` e `src/s3-store.ts` na revisão `e663993`
> e o contrato de distribuição (`distribution.yaml`, `src/release-flow.ts`),
> além do workflow `release.yml`.

## 1. Objetivo e limites

Definir a autorização operacional mínima para a identidade que grava o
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

## 3. Identidade proposta

Uma única identidade operacional MinIO para o histórico atende tanto o fluxo
automático quanto o uso manual autorizado, sem separação por fase:

| Identidade | Uso | Ações mínimas | Recurso | Segredo |
| --- | --- | --- | --- | --- |
| `releases-historico` | fluxo automático e uso manual autorizado | `s3:GetObject`, `s3:PutObject` | `arn:aws:s3:::<bucket>/releases-v1/<produto>/*` | segredo único da identidade |
| `releases-artefatos` (futura, condicional) | publicação de artefatos/Registry | **não definido** | **não definido** | separado; nunca reutilizar o do histórico |

Policy mínima (a mesma para o fluxo e para o uso manual autorizado):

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

**Por que uma única identidade:** o fluxo atual usa um único `HistoryStore` e
uma única cadeia por produto (`src/release-flow.ts:41-43`). O fluxo grava o
candidate e avança o head; a promoção lê a cadeia inteira (`verify`) e grava o
final no mesmo prefixo (`release-flow.ts:59-90`). O uso manual autorizado opera
nas mesmas chaves e precisa das mesmas operações. Não há bucket por fase nem
privilégio IAM distinto entre fluxo e uso manual; a autorização do uso manual é
uma solicitação explícita do usuário ligada ao candidato exato.

**Pré-requisitos do servidor** (valem para a identidade do histórico):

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
| Autorização da promoção | solicitação explícita do usuário ligada ao candidato exato, conferida pelo chamador (`promotion.ts:3-6`); sem gate adicional no GitHub | Não |

Ponto crítico: uma credencial válida pode chamar `HistoryStore.commit` e gravar
qualquer `kind` permitido. A policy não separa "quem publica candidate" de "quem
publica final". Essa barreira existe no workflow e na disciplina de código, e a
promoção depende de solicitação explícita do usuário ligada ao candidato exato,
sem gate adicional no GitHub. Ela **não** deve ser descrita como garantia IAM.

## 5. Separação QA/MAIN: decisão autorizada

A decisão autorizada é uma cadeia única por produto, sem buckets por fase:
mesmo bucket e prefixo, com a única identidade operacional MinIO cobrindo o
fluxo e o uso manual autorizado. O isolamento entre QA e MAIN é operacional,
não físico. A promoção lê o candidate e grava o final no mesmo prefixo; um
bucket separado por ambiente faria `promote` não encontrar o candidate e
exigiria desenho e autorização próprios.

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
4. **Credenciais estáticas**: o transporte só aceita `accessKey`/`secretKey`;
   não há OIDC/STS. Credencial temporária exigiria alteração de código.
5. **Sem `delete`**: registro órfão de tentativa interrompida permanece. Coleta
   ou retenção exigiria permissão e procedimento não previstos.
6. **Integração de CI**: nenhum workflow consome o histórico hoje; falta definir
   job, ambiente e entrega de segredo.
7. **Autorização da promoção**: depende de solicitação explícita do usuário
   ligada ao candidato exato; não há gate adicional no GitHub e IAM não
   substitui essa autorização.
8. **Versionamento/object lock do bucket**: não são exigidos pelo código e não
   devem ser apresentados como garantia existente.
9. **Publicação de artefatos/Registry**: contrato e identidade ainda não
   existem (seção 6).

## 8. O que esta proposta não faz

- Não acessa infraestrutura remota.
- Não cria usuário, policy, bucket ou segredo.
- Não ativa workflow, não publica release e não altera `release.yml`.
- Não altera `src/` nem qualquer outro documento.

A aplicação exige autorização explícita e o preenchimento das lacunas acima.

# Identidade do repositório

- Repositório: sejahome-releases
- Prefixo de projetos: RELEASES
- Categoria: tool
- Finalidade: camada genérica de contrato, versionamento, histórico e orquestração de publicação dos produtos SejaHome.

# Responsabilidades e limites

- Fornece o contrato declarativo (`distribution.yaml`), a CLI, as bibliotecas de versão/histórico/promoção e a lógica compartilhada dos fluxos.
- A camada compartilhada concentra contrato, versionamento, histórico, promoção e a coordenação determinística do fluxo; workflows e adaptadores autorizados executam as operações externas correspondentes. A separação entre lógica, orquestração e efeitos é definida pelo contrato, sem restringir antecipadamente onde cada operação será implementada.
- Produtos declaram identidade/categoria no `AGENTS.md` local e distribuição em `distribution.yaml`; destinos são resolvidos pelo inventário, sem IP, caminho absoluto ou credencial no manifesto.
- `standard` usa o fluxo oficial; `override` está reservado e não implementado. Não crie motor de composição, plugin ou parâmetro individual sem necessidade aprovada.
- Não dependa de shctl ou da 8010; mecanismos temporários de consumo usam apenas recursos nativos de MinIO/Registry quando autorizados.
- Preserve consumidores existentes até que a substituição esteja autorizada e operacionalmente segura.

# Técnico

- TypeScript estrito, sem `any` injustificado; Node 22, ESM e dependências existentes (`ajv`, `yaml`).
- Não versione segredos, credenciais ou `.env` reais; exemplos declarativos são permitidos.
- Verificação: `pnpm lint`, `pnpm test`, `pnpm build` e `pnpm exec tsx cli/release-platform.ts product validate distribution.yaml --repo .`.

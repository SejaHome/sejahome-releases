# Chamadores standard — exemplos inativos

Estes YAML não são workflows instalados. PR valida a receita sem gravar histórico. Os exemplos de QA e MAIN mostram, respectivamente, os pontos de entrada para candidate e promoção sem rebuild. O exemplo reutilizável recusa execução de publicação até que existam adaptadores autorizados.

O pino é um SHA completo e verificado do motor; os placeholders não são executáveis. Antes de qualquer ativação, são necessários um pino aprovado, destinos e identidades autorizados, verificação de artefatos publicados e uma fonte independente de autorização para MAIN. O plano e o checkout do produto não são fonte de aprovação.

A simulação local usa os adaptadores em `tests/release-platform-flow-cli.spec.ts`, sem GitHub Actions ou armazenamento real. A proposta de permissões está em [Identidades de histórico](../../docs/identidades-historico.md).

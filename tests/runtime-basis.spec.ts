import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  digestOf,
  type HistoryArtifact,
  type HistoryEvent,
  type HistoryKind,
  type HistoryRecord,
} from '../src/history.js';
import { buildStackRcPayload } from '../src/stack-rc-payload.js';
import {
  RuntimeBasisError,
  RuntimeBasisExceptionRequiredError,
  resolveRuntimeBasis,
  type RuntimeBasis,
  type RuntimeBasisException,
} from '../src/runtime-basis.js';

const PRODUCT = 'docs-public';
const VERSION = '2026.12.01-rc01';
const COMMIT = 'a'.repeat(40);
const OTHER_COMMIT = 'b'.repeat(40);
const BASED_ON = '2026.11.04';
const TIMESTAMP = '2026-12-10T12:00:00Z';
const IMAGE_NAME = 'registry.sejahome.example/docs-public';
const IMAGE_DIGEST = `sha256:${'b'.repeat(64)}`;
const BUNDLE_DIGEST = `sha256:${'c'.repeat(64)}`;

const BUNDLE: HistoryArtifact = {
  kind: 'package',
  name: 'docs-public.tar',
  uri: 'minio://releases/docs-public.tar',
  digest: BUNDLE_DIGEST,
};

function imageArtifact(digest = IMAGE_DIGEST): HistoryArtifact {
  return { kind: 'oci', name: IMAGE_NAME, uri: IMAGE_NAME, digest };
}

function artifacts(digest = IMAGE_DIGEST): HistoryArtifact[] {
  return [BUNDLE, imageArtifact(digest)];
}

type Entry = {
  readonly kind: HistoryKind;
  readonly version: string;
  readonly commit?: string;
  readonly artifacts?: readonly HistoryArtifact[];
};

/** Cadeia sintética já verificável pelo próprio contrato de histórico. */
function chain(entries: readonly Entry[]): HistoryRecord[] {
  const records: HistoryRecord[] = [];
  let previous: string | null = null;
  entries.forEach((entry, index) => {
    const event: HistoryEvent = {
      schema: 1,
      product: PRODUCT,
      revision: index + 1,
      previous,
      operationId: `op:${index + 1}`,
      kind: entry.kind,
      version: entry.version,
      sourceCommit: entry.commit ?? COMMIT,
      artifacts: entry.artifacts ?? [],
      at: '2026-12-01T00:00:00.000Z',
    };
    const record = { digest: digestOf(event), event };
    records.push(record);
    previous = record.digest;
  });
  return records;
}

/** Manifesto RC real, montado pelo contrato existente a partir do candidate. */
function rcManifest(basedOn = BASED_ON) {
  return buildStackRcPayload(
    {
      product: PRODUCT,
      version: VERSION,
      sourceCommit: COMMIT,
      bundle: {
        kind: 'package',
        name: BUNDLE.name,
        file: BUNDLE.name,
        digest: BUNDLE.digest,
        uri: BUNDLE.uri,
      },
      image: {
        kind: 'oci',
        name: IMAGE_NAME,
        digest: IMAGE_DIGEST,
        uri: IMAGE_NAME,
      },
    },
    { basedOn, timestamp: TIMESTAMP },
  );
}

type RequestOptions = {
  readonly candidateDigest?: string;
  readonly rcManifest?: unknown;
  readonly overrides?: unknown;
};

function request(
  records: readonly HistoryRecord[],
  options: RequestOptions = {},
): unknown {
  return {
    product: PRODUCT,
    version: VERSION,
    sourceCommit: COMMIT,
    records,
    ...(options.candidateDigest === undefined
      ? {}
      : { candidateDigest: options.candidateDigest }),
    ...(options.rcManifest === undefined ? {} : { rcManifest: options.rcManifest }),
    ...(options.overrides === undefined ? {} : { overrides: options.overrides }),
  };
}

function runtimeError(pattern?: RegExp): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof RuntimeBasisError);
    if (pattern) assert.match(error.message, pattern);
    return true;
  };
}

function missingExceptions(
  expected: readonly RuntimeBasisException[],
): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof RuntimeBasisExceptionRequiredError);
    assert.deepEqual([...error.missing].sort(), [...expected].sort());
    return true;
  };
}

test('replay da QA usa a imagem do candidate exato e o basedOn do manifesto RC', () => {
  const candidate = chain([
    { kind: 'candidate-published', version: VERSION, artifacts: artifacts() },
  ])[0];
  assert.ok(candidate);

  const result = resolveRuntimeBasis(request([candidate], {
    candidateDigest: candidate.digest,
    rcManifest: rcManifest(),
  }));

  const expected: RuntimeBasis = {
    product: PRODUCT,
    version: VERSION,
    sourceCommit: COMMIT,
    basedOn: BASED_ON,
    image: `${IMAGE_NAME}@${IMAGE_DIGEST}`,
    imageName: IMAGE_NAME,
    imageDigest: IMAGE_DIGEST,
    replay: true,
    candidateDigest: candidate.digest,
    imageSource: 'candidate',
    basedOnSource: 'rc-manifest',
  };
  assert.deepEqual(result, expected);
});

test('replay da QA recusa manifesto RC com digest divergente do candidate', () => {
  const candidate = chain([
    { kind: 'candidate-published', version: VERSION, artifacts: artifacts() },
  ])[0];
  assert.ok(candidate);

  const source = rcManifest();
  const tampered = {
    ...source,
    artifacts: source.artifacts.map((artifact) => ({ ...artifact })),
  };
  const image = tampered.artifacts.find((artifact) => artifact.name === IMAGE_NAME);
  assert.ok(image);
  image.digest = `sha256:${'e'.repeat(64)}`;

  assert.throws(
    () => resolveRuntimeBasis(request([candidate], {
      candidateDigest: candidate.digest,
      rcManifest: tampered,
    })),
    runtimeError(/diverge o digest/),
  );
});

test('replay da QA exige o manifesto RC e não aceita exceções', () => {
  const candidate = chain([
    { kind: 'candidate-published', version: VERSION, artifacts: artifacts() },
  ])[0];
  assert.ok(candidate);

  assert.throws(
    () => resolveRuntimeBasis(request([candidate], {
      candidateDigest: candidate.digest,
    })),
    runtimeError(/manifesto RC/),
  );

  assert.throws(
    () => resolveRuntimeBasis(request([candidate], {
      candidateDigest: candidate.digest,
      rcManifest: rcManifest(),
      overrides: { image: `${IMAGE_NAME}@${IMAGE_DIGEST}` },
    })),
    runtimeError(/não aceita exceções/),
  );
});

test('replay da QA usa o candidateDigest para desempatar o candidate exato', () => {
  const active = artifacts();
  const records = chain([
    { kind: 'candidate-published', version: VERSION, artifacts: artifacts(`sha256:${'1'.repeat(64)}`) },
    { kind: 'candidate-published', version: VERSION, artifacts: active },
  ]);
  const exact = records[1];
  assert.ok(exact);

  assert.throws(
    () => resolveRuntimeBasis(request(records, { rcManifest: rcManifest() })),
    runtimeError(/candidateDigest/),
  );

  const result = resolveRuntimeBasis(request(records, {
    candidateDigest: exact.digest,
    rcManifest: rcManifest(),
  }));
  assert.equal(result.replay, true);
  assert.equal(result.candidateDigest, exact.digest);
  assert.equal(result.image, `${IMAGE_NAME}@${IMAGE_DIGEST}`);
});

test('candidate novo usa o último final inequívoco e reutiliza a imagem com equivalência explícita', () => {
  const records = chain([
    {
      kind: 'final-published',
      version: '2026.10.02',
      artifacts: artifacts(`sha256:${'1'.repeat(64)}`),
    },
    {
      kind: 'final-published',
      version: BASED_ON,
      artifacts: artifacts(`sha256:${'2'.repeat(64)}`),
    },
  ]);

  const result = resolveRuntimeBasis(request(records, {
    overrides: { equivalentRuntime: true },
  }));

  assert.equal(result.basedOn, BASED_ON);
  assert.equal(result.basedOnSource, 'history');
  assert.equal(result.image, `${IMAGE_NAME}@sha256:${'2'.repeat(64)}`);
  assert.equal(result.imageSource, 'final');
  assert.equal(result.replay, false);
  assert.equal(result.candidateDigest, null);
});

test('candidate novo sem equivalência de runtime não reutiliza a imagem automaticamente', () => {
  const records = chain([
    { kind: 'final-published', version: BASED_ON, artifacts: artifacts() },
  ]);

  assert.throws(
    () => resolveRuntimeBasis(request(records)),
    missingExceptions(['image']),
  );
});

test('candidate novo sem final verificado exige as duas exceções', () => {
  assert.throws(
    () => resolveRuntimeBasis(request([])),
    missingExceptions(['basedOn', 'image']),
  );
});

test('final ambíguo para o basedOn exige exceção de imagem', () => {
  const records = chain([
    {
      kind: 'final-published',
      version: BASED_ON,
      artifacts: artifacts(`sha256:${'3'.repeat(64)}`),
    },
    {
      kind: 'final-published',
      version: BASED_ON,
      artifacts: artifacts(`sha256:${'4'.repeat(64)}`),
    },
  ]);

  assert.throws(
    () => resolveRuntimeBasis(request(records, {
      overrides: { basedOn: BASED_ON, equivalentRuntime: true },
    })),
    missingExceptions(['image']),
  );
});

test('candidate novo aceita exceções explícitas de imagem e basedOn', () => {
  const result = resolveRuntimeBasis(request([], {
    overrides: {
      image: `${IMAGE_NAME}@${IMAGE_DIGEST}`,
      basedOn: '2026.09.01',
    },
  }));

  assert.equal(result.basedOn, '2026.09.01');
  assert.equal(result.basedOnSource, 'override');
  assert.equal(result.image, `${IMAGE_NAME}@${IMAGE_DIGEST}`);
  assert.equal(result.imageSource, 'override');
});

test('helper recusa versão já usada por outro commit e imagem não imutável', () => {
  const records = chain([
    {
      kind: 'candidate-published',
      version: VERSION,
      commit: OTHER_COMMIT,
      artifacts: artifacts(),
    },
  ]);

  assert.throws(
    () => resolveRuntimeBasis(request(records, { rcManifest: rcManifest() })),
    runtimeError(/já registrada para outro commit/),
  );

  assert.throws(
    () => resolveRuntimeBasis(request([], {
      overrides: {
        basedOn: BASED_ON,
        image: 'registry.sejahome.example/docs-public:latest',
      },
    })),
    runtimeError(/imutável/),
  );
});

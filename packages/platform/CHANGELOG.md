# @mastra/platform

## 0.6.0-alpha.20

### Patch Changes

- `PlatformKnowledge` now follows the hosted instance's `requireExpectedVersion` setting when it uses a project or organization access token. When the instance asks for it, an agent must pass the `expectedVersion` it read to edit, move, merge or delete a page, so it can't replace a change it never saw. Tools with an app token now also describe the version as required. ([#34474](https://github.com/mastra-ai/mastra/pull/34474))
- Updated dependencies [[`0c47e32`](https://github.com/mastra-ai/mastra/commit/0c47e321cb1d7fee3f24b49a723871aa84e2347b), [`1276ff4`](https://github.com/mastra-ai/mastra/commit/1276ff41cbb638f64e41f3f0d61cb69432b6e315), [`ecfae2f`](https://github.com/mastra-ai/mastra/commit/ecfae2f8923432db233a49aef52bbf48258434d7), [`e8423a8`](https://github.com/mastra-ai/mastra/commit/e8423a87df3b12d4404bcee92abcfa4b74fee63f), [`66b41b9`](https://github.com/mastra-ai/mastra/commit/66b41b9cbb950fced5edad06e4c275f4c16f30e8), [`2654b66`](https://github.com/mastra-ai/mastra/commit/2654b66b40e38831cb254e726be9a6d6c744990e), [`e8423a8`](https://github.com/mastra-ai/mastra/commit/e8423a87df3b12d4404bcee92abcfa4b74fee63f), [`4a83b15`](https://github.com/mastra-ai/mastra/commit/4a83b15bc7e8c6a2abb999e5fe9b54e417e07b8a), [`d46a03e`](https://github.com/mastra-ai/mastra/commit/d46a03e1fe22e23672ef3fc968d3cf0f1ebce882), [`8342ee5`](https://github.com/mastra-ai/mastra/commit/8342ee57c9d21a95f35c5d1081bd151b2b70a24c), [`8225f28`](https://github.com/mastra-ai/mastra/commit/8225f288001c7c5c58e3d8352bda29d99f1eff28), [`4580d02`](https://github.com/mastra-ai/mastra/commit/4580d022ea2e66b1070cf8f9141874a29452fc2c), [`00b3642`](https://github.com/mastra-ai/mastra/commit/00b3642f3f2bd4747db67cc3043f94a65738424d), [`8329dcd`](https://github.com/mastra-ai/mastra/commit/8329dcdc20178661854a58562b7501c1bd1c9e71), [`4bbbe98`](https://github.com/mastra-ai/mastra/commit/4bbbe98d1906056f653b0b04a1fbaffaf2a1b0b8)]:
  - @mastra/core@1.92.0-alpha.20
  - @mastra/libsql@1.36.0-alpha.14
  - @mastra/pg@1.42.0-alpha.17
  - @mastra/connect@1.8.0-alpha.3
  - @mastra/client-js@1.67.0-alpha.20

## 0.6.0-alpha.19

### Patch Changes

- Updated dependencies [[`146c87c`](https://github.com/mastra-ai/mastra/commit/146c87cb660d588fa484d28f56254fc26377dbe7), [`5ce9361`](https://github.com/mastra-ai/mastra/commit/5ce9361421bab8e02a1d5e0f2d8a36163c817b2d), [`8c754d7`](https://github.com/mastra-ai/mastra/commit/8c754d7cd9ed4b31f2c1296dbca25f646a0b667c), [`46e4636`](https://github.com/mastra-ai/mastra/commit/46e463687425c0102b31fcaae830976377f169eb), [`69aade6`](https://github.com/mastra-ai/mastra/commit/69aade62b117e112b4d46647d471a210f66d4d2d), [`b00e841`](https://github.com/mastra-ai/mastra/commit/b00e8410a3ead9e930f11482af1e2ce8889b1300)]:
  - @mastra/pg@1.42.0-alpha.16
  - @mastra/libsql@1.36.0-alpha.13
  - @mastra/core@1.92.0-alpha.19
  - @mastra/client-js@1.67.0-alpha.19

## 0.6.0-alpha.18

### Patch Changes

- `listPageActivity` can now read one folder of a busy scope oldest first, so a reader no longer has to fetch and drop every unrelated change itself. `folderId` returns only events of that page and the pages under it, by where they are now. The store skips the rest. When no more events match, `scannedTo` says the last position it checked. A reader can continue after it instead of checking the skipped events again. ([#34525](https://github.com/mastra-ai/mastra/pull/34525))

  ```ts
  const { events, nextCursor, scannedTo } = await storage.listPageActivity({
    read,
    order: 'asc',
    folderId: folder.id,
    after: savedPosition,
  });
  savedPosition = nextCursor ?? scannedTo ?? events.at(-1)?.position ?? savedPosition;
  ```

  `folderId` works only with `order: 'asc'`. It stops at child scopes. Check `storage.getCapabilities().supportsActivityFolder` before using it: older stores can ignore the filter. PlatformKnowledge rejects it with `KnowledgeUnsupportedCapabilityError`. In-memory, LibSQL and PostgreSQL support it. MySQL and MongoDB refuse it with a `RangeError`, as they refuse oldest-first reads.

- Updated dependencies [[`2694ecd`](https://github.com/mastra-ai/mastra/commit/2694ecd8459c3bf7200f5fa714caf764487bb1ed), [`78711a8`](https://github.com/mastra-ai/mastra/commit/78711a81de8e1aea55204bd45db6c07ac18e9dab), [`143b350`](https://github.com/mastra-ai/mastra/commit/143b350078daaec351a20fadb5348bc05a31b37b), [`0ace12d`](https://github.com/mastra-ai/mastra/commit/0ace12df745b42fcb2fc52faaddabc0b20cd6e25), [`a330509`](https://github.com/mastra-ai/mastra/commit/a33050937f9f8e35cd01aa242732892c45c6c7bd), [`a87cc35`](https://github.com/mastra-ai/mastra/commit/a87cc350f1548f8fef81547dd9ddbd9b0381f8c0), [`585588e`](https://github.com/mastra-ai/mastra/commit/585588e59d918c0881cda068ff5c13571bf1b40a), [`43c20b2`](https://github.com/mastra-ai/mastra/commit/43c20b252e55a751aa7455165b1f4c8040434c54), [`a87cc35`](https://github.com/mastra-ai/mastra/commit/a87cc350f1548f8fef81547dd9ddbd9b0381f8c0), [`8c7d8b8`](https://github.com/mastra-ai/mastra/commit/8c7d8b8b179705941594f93b0c170f3006aaeada)]:
  - @mastra/core@1.92.0-alpha.18
  - @mastra/pg@1.42.0-alpha.15
  - @mastra/libsql@1.36.0-alpha.12
  - @mastra/client-js@1.67.0-alpha.18

## 0.6.0-alpha.17

### Patch Changes

- Updated dependencies [[`10e1e41`](https://github.com/mastra-ai/mastra/commit/10e1e410bc5e7326ad87fd296be364930e368d43), [`883887f`](https://github.com/mastra-ai/mastra/commit/883887fbcb4b561326103429698e0ad5809559f3), [`5072e89`](https://github.com/mastra-ai/mastra/commit/5072e898c6d59435d62439447b148003b5139922), [`0ffd789`](https://github.com/mastra-ai/mastra/commit/0ffd78993e7d81515be83002bb4f62ee43cc17a3)]:
  - @mastra/core@1.92.0-alpha.17
  - @mastra/pg@1.42.0-alpha.14
  - @mastra/libsql@1.36.0-alpha.11
  - @mastra/client-js@1.67.0-alpha.17

## 0.6.0-alpha.16

### Patch Changes

- Updated dependencies [[`b499534`](https://github.com/mastra-ai/mastra/commit/b499534f9cf2b7e192fb0fc267ee7336d02bb225), [`21bc8fb`](https://github.com/mastra-ai/mastra/commit/21bc8fb3dcf11ff5c8d06990cad08f9ed4fbd45e), [`f3ec86c`](https://github.com/mastra-ai/mastra/commit/f3ec86ca8183704e44e2e25b8e8c19a942a6eb7c), [`bf34c71`](https://github.com/mastra-ai/mastra/commit/bf34c718777118786b5e986248c79f62d002d183), [`605c621`](https://github.com/mastra-ai/mastra/commit/605c6214a6959206a4be782abb7eb93db489294c), [`8bd3046`](https://github.com/mastra-ai/mastra/commit/8bd3046aa893ef801dbe00097c1021ba551f9ec6), [`75bbef2`](https://github.com/mastra-ai/mastra/commit/75bbef266c899a498daae9d6d57765605c315a80), [`a9f6989`](https://github.com/mastra-ai/mastra/commit/a9f69897f77101641c6440591be461018c6fe5f0), [`63b293c`](https://github.com/mastra-ai/mastra/commit/63b293cbc57b3ab3d90a8013da270069cf7b918d), [`b006b9a`](https://github.com/mastra-ai/mastra/commit/b006b9a7ed0a2cee14c387f14bbec1e0d01b2e4a)]:
  - @mastra/core@1.92.0-alpha.16
  - @mastra/pg@1.42.0-alpha.13
  - @mastra/libsql@1.36.0-alpha.11
  - @mastra/client-js@1.67.0-alpha.16

## 0.6.0-alpha.15

### Patch Changes

- Updated dependencies [[`ef996c9`](https://github.com/mastra-ai/mastra/commit/ef996c9737a888dd45fd2b50e01c3c6fec3d2e0a), [`a3a0c85`](https://github.com/mastra-ai/mastra/commit/a3a0c8552c33e0d579a8ba7edc0c4a76969651a2), [`655a894`](https://github.com/mastra-ai/mastra/commit/655a8941d6df4c7249d4d7ce6ba946e0e7437725), [`4f18277`](https://github.com/mastra-ai/mastra/commit/4f18277fbbce3183af2f18a02a9e983c8f8e3b60), [`33fe5b3`](https://github.com/mastra-ai/mastra/commit/33fe5b3a736d3684d45baa2e77fba761cef5e40c), [`594fdbf`](https://github.com/mastra-ai/mastra/commit/594fdbf376fedce75b6f74ac0a9f6173480ebc4d), [`c73445d`](https://github.com/mastra-ai/mastra/commit/c73445d948d5332394b5195b73c8f304b84ed108), [`ef996c9`](https://github.com/mastra-ai/mastra/commit/ef996c9737a888dd45fd2b50e01c3c6fec3d2e0a), [`3136a45`](https://github.com/mastra-ai/mastra/commit/3136a4528ab1394387f5879b738bfcb896519d69)]:
  - @mastra/core@1.92.0-alpha.15
  - @mastra/pg@1.42.0-alpha.12
  - @mastra/libsql@1.36.0-alpha.11
  - @mastra/client-js@1.67.0-alpha.15

## 0.6.0-alpha.14

### Patch Changes

- Refused Knowledge page, note and sequence writes now carry a stable error ID, so you can tell them apart without matching message text. Messages are unchanged, so agents still read why a write was refused. The serialized error and the tracked exception carry the ID instead of the message, which keeps page text out of exported logs. ([#34324](https://github.com/mastra-ai/mastra/pull/34324))

  ```ts
  import { MastraError } from '@mastra/core/error';

  try {
    await tools.knowledge_page.execute(input, context);
  } catch (error) {
    if (error instanceof MastraError && error.id === 'KNOWLEDGE_PAGE_HAS_CHILDREN') {
      // Move or delete the child pages first.
    }
  }
  ```

- Updated dependencies [[`cb4b656`](https://github.com/mastra-ai/mastra/commit/cb4b656ca9a93379550a7e29349d3e0dc3775925), [`0a1b0fd`](https://github.com/mastra-ai/mastra/commit/0a1b0fda950962fe0df36359dc47a1902c076ec5), [`012caa7`](https://github.com/mastra-ai/mastra/commit/012caa75a5e4075e54ed052af80d72dcf034e580), [`33eba24`](https://github.com/mastra-ai/mastra/commit/33eba241db217baafa9ccfd37ed0f1714e02e9a7), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`19a3641`](https://github.com/mastra-ai/mastra/commit/19a364193dbede733d53f1056cad2f276037dc8e), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`ac0581f`](https://github.com/mastra-ai/mastra/commit/ac0581f098603e09fbfb38d4759f3aef641a3ba1), [`3e8efd4`](https://github.com/mastra-ai/mastra/commit/3e8efd444413f64f0c54be0e5c42b88ee8011fc1), [`bd95721`](https://github.com/mastra-ai/mastra/commit/bd957215c230b165a12534c83d35d329288da840), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`1080c8a`](https://github.com/mastra-ai/mastra/commit/1080c8a4612a9df46a7858e1bd46af9058c4936b), [`2331d2c`](https://github.com/mastra-ai/mastra/commit/2331d2c600af799c36cd7bb7c11c8be7bdd375f7), [`cd390fa`](https://github.com/mastra-ai/mastra/commit/cd390fa602bcf511f626049fe29019120326ab1d), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`b284598`](https://github.com/mastra-ai/mastra/commit/b284598cd87286769302ecde2d35d343092e28af), [`2205595`](https://github.com/mastra-ai/mastra/commit/2205595923ebcaaf6e001a2cd1ca7015ba84abc4), [`ad33011`](https://github.com/mastra-ai/mastra/commit/ad33011e6d3aa7d665a4a00af5f91d1bd072299b), [`a1558f1`](https://github.com/mastra-ai/mastra/commit/a1558f1213dcf5b991256f797e68da01e2f78164), [`8748e5a`](https://github.com/mastra-ai/mastra/commit/8748e5a248095a405a497fd45bd6b8d013f1e236), [`3553c07`](https://github.com/mastra-ai/mastra/commit/3553c07ef9be946e58f6a73a7df5e322e63ccc41), [`b284598`](https://github.com/mastra-ai/mastra/commit/b284598cd87286769302ecde2d35d343092e28af), [`f152de1`](https://github.com/mastra-ai/mastra/commit/f152de10d5afdc30f223e9c2407c7e6c151a7287), [`b284598`](https://github.com/mastra-ai/mastra/commit/b284598cd87286769302ecde2d35d343092e28af), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`e939509`](https://github.com/mastra-ai/mastra/commit/e939509a1a6171bcb7fc4412d29129c890e0d54c), [`6ec5828`](https://github.com/mastra-ai/mastra/commit/6ec5828a60c1318a88590d11d7763bc4b27d479d), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`f1ee5eb`](https://github.com/mastra-ai/mastra/commit/f1ee5eb525de9d538e5173492268ad99a336184c), [`a0c39d5`](https://github.com/mastra-ai/mastra/commit/a0c39d5a742ee90cb8994d80eada2eaa0e351471), [`b5a6248`](https://github.com/mastra-ai/mastra/commit/b5a624875b4851567e2ef81c03c9604150e7ff72), [`9d98b33`](https://github.com/mastra-ai/mastra/commit/9d98b33afa77d32701e16b674c0941e321cda5a9), [`2cda1c2`](https://github.com/mastra-ai/mastra/commit/2cda1c28f269ab3442291acdca7d9fc35260202d), [`3e8efd4`](https://github.com/mastra-ai/mastra/commit/3e8efd444413f64f0c54be0e5c42b88ee8011fc1), [`3553c07`](https://github.com/mastra-ai/mastra/commit/3553c07ef9be946e58f6a73a7df5e322e63ccc41), [`8d1038a`](https://github.com/mastra-ai/mastra/commit/8d1038aab25f66449573d6b42d794be50c946d67), [`4f54fc2`](https://github.com/mastra-ai/mastra/commit/4f54fc21de25995dee5cf7b8989f8edde4099a97), [`b97a37e`](https://github.com/mastra-ai/mastra/commit/b97a37e2865d2344d22dc083a7c78ee1c5e64531), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`0f48c77`](https://github.com/mastra-ai/mastra/commit/0f48c7758d3b5d6a8d3ddf7bfeab259b32f70a3b), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0)]:
  - @mastra/core@1.92.0-alpha.14
  - @mastra/agent-browser@0.8.2-alpha.0
  - @mastra/client-js@1.67.0-alpha.14
  - @mastra/pg@1.42.0-alpha.11
  - @mastra/libsql@1.36.0-alpha.10
  - @mastra/connect@1.7.2-alpha.2

## 0.6.0-alpha.13

### Patch Changes

- Updated dependencies [[`139a054`](https://github.com/mastra-ai/mastra/commit/139a054f7ac69f111dbaee7762e2afe02014137b), [`109cb54`](https://github.com/mastra-ai/mastra/commit/109cb546d0f0497a01825b71ccaef32c1cbca962), [`db7f3b6`](https://github.com/mastra-ai/mastra/commit/db7f3b6f5360a946eb14b6115152f9b05f2ba682), [`7af6312`](https://github.com/mastra-ai/mastra/commit/7af631256de9701aff6e750602d33b8b5e84c0ed), [`4e4d38b`](https://github.com/mastra-ai/mastra/commit/4e4d38bad2079b75517500cf548cc267846a9201), [`47f290f`](https://github.com/mastra-ai/mastra/commit/47f290f9cacecf5c29977091d0acf4dd1651a5dd), [`aab099d`](https://github.com/mastra-ai/mastra/commit/aab099dcfe735ac9f6ed65a6cab40d72c2ec6975), [`ec284cb`](https://github.com/mastra-ai/mastra/commit/ec284cb06eb99d8c0a22a70e9a260a64b926b015), [`b280ffd`](https://github.com/mastra-ai/mastra/commit/b280ffd647c4e70502da9323d2ba77db56602144), [`3db9969`](https://github.com/mastra-ai/mastra/commit/3db996910215ed17b5a033e7d07ea64d14d32d78), [`47f290f`](https://github.com/mastra-ai/mastra/commit/47f290f9cacecf5c29977091d0acf4dd1651a5dd), [`f830521`](https://github.com/mastra-ai/mastra/commit/f830521db0275d51a1b3b25d311fe33af2bbdb0b), [`5474cf0`](https://github.com/mastra-ai/mastra/commit/5474cf06693d9afe7c8fa7011b78bd5d52cd6df5)]:
  - @mastra/core@1.92.0-alpha.13
  - @mastra/pg@1.42.0-alpha.10
  - @mastra/libsql@1.36.0-alpha.9
  - @mastra/client-js@1.67.0-alpha.13

## 0.6.0-alpha.12

### Minor Changes

- Added `project.getObservabilityReader()`, so your self-hosted app's Studio can show the traces, scores, metrics, logs and feedback your app sends to a Mastra Platform project. It works under `mastra dev` and in deployed apps, on every server adapter, and follows your app's auth. ([#33708](https://github.com/mastra-ai/mastra/pull/33708))

  ```ts
  const project = new MastraProject();

  export const mastra = new Mastra({
    observability: new Observability({
      configs: { default: { serviceName: 'mastra', exporters: [new MastraPlatformExporter()] } },
      reader: project.getObservabilityReader(),
    }),
    server: { auth: myAuthProvider },
  });
  ```

  The reader only answers reads:

  - Scores and feedback added in Studio are written to the app's observability store and reach the project through `MastraPlatformExporter`, up to five seconds later. Without `storage`, Mastra's in-memory store handles this; a `storage` without an observability domain makes these writes fail. With `contextMode: 'resolve'`, they answer 404 `TRACE_NOT_FOUND` for traces only the project has.
  - Deleting scores, feedback or traces, scoring traces, replacing feedback and updating its review status from Studio answer 501 (`OBSERVABILITY_READER_UNSUPPORTED`). Studio still shows the feedback delete and mark-reviewed actions, which get the 501.
  - Feedback read from the project has no `author`.
  - The legacy `/api/scores` and `/api/logs` routes still read the app's storage.
  - Reads scoped by the reserved `organizationId` request-context key answer 501 (`OBSERVABILITY_READER_UNSUPPORTED`): the project can't filter by your app's tenants.
  - Results default to the app's environment, but anyone who may read observability can read every environment in the project.
  - The project validates reads with its own `@mastra/core` version, so a filter newer than the project's is rejected or ignored until it updates.
  - With auth configured, it only answers signed-in users. Without auth (neither `server.auth` nor `studio.auth`), it answers every caller, so anyone who can reach your app can read the whole project: set `server.auth` before exposing it.

### Patch Changes

- Fixed datasets storage failing on large projects. Reading every row (`perPage: false` lists and `getItemsByVersion`) now fetches 500 rows per request, so running and comparing experiments works on large datasets. ([#34049](https://github.com/mastra-ai/mastra/pull/34049))
- Updated dependencies [[`0945e49`](https://github.com/mastra-ai/mastra/commit/0945e493ff3ab42cf117ac415d74c4a2351130cc), [`d64f1d2`](https://github.com/mastra-ai/mastra/commit/d64f1d28d12a10213f8578a41e7a2fea09fe9927), [`2f6b205`](https://github.com/mastra-ai/mastra/commit/2f6b2056293741c19f4546b3308d8ccd0ed9f995), [`4debf72`](https://github.com/mastra-ai/mastra/commit/4debf7240e7609c0058d2ea9844ba1e6edc963c4), [`2a8ae46`](https://github.com/mastra-ai/mastra/commit/2a8ae468cb90095a47698df079cb8af92235e0c5), [`4bf8b94`](https://github.com/mastra-ai/mastra/commit/4bf8b94578a3a795156750b0c6093c8a24b7f10d), [`0945e49`](https://github.com/mastra-ai/mastra/commit/0945e493ff3ab42cf117ac415d74c4a2351130cc), [`98da857`](https://github.com/mastra-ai/mastra/commit/98da85750dc0885bb331920303765336713f4b94), [`1cb89da`](https://github.com/mastra-ai/mastra/commit/1cb89da68f489f90dff4b3ece06db84eb33228f7), [`e2ea225`](https://github.com/mastra-ai/mastra/commit/e2ea225fda3beeeb1d8cdd0ed254f75140c60fea), [`c22b6d1`](https://github.com/mastra-ai/mastra/commit/c22b6d11ba46e8ddc88de8cd206c91a9a66bf106), [`e9b5e3d`](https://github.com/mastra-ai/mastra/commit/e9b5e3d06e1286e6cb72ca24d58051032d7a1279), [`5aa7eae`](https://github.com/mastra-ai/mastra/commit/5aa7eae7b5def772acdc3e8977723b88e6d6b982), [`c6a2d0b`](https://github.com/mastra-ai/mastra/commit/c6a2d0b041fc76035066a62dea4924c59912be36), [`0353292`](https://github.com/mastra-ai/mastra/commit/0353292b7c5449f0724c58a7f2664ba1621d5233), [`d9b03c8`](https://github.com/mastra-ai/mastra/commit/d9b03c8310093b7c27c8f7733d20b96d6b590def), [`0396e4c`](https://github.com/mastra-ai/mastra/commit/0396e4cdf30e10c0539627ac25bb38faacdda81e), [`d376d00`](https://github.com/mastra-ai/mastra/commit/d376d0030cf66d6d0d0794ee51f955f06941faeb), [`791969d`](https://github.com/mastra-ai/mastra/commit/791969de57241cb4d04910e8fbbad91bb67321ca)]:
  - @mastra/core@1.92.0-alpha.12
  - @mastra/pg@1.42.0-alpha.9
  - @mastra/libsql@1.36.0-alpha.8
  - @mastra/client-js@1.67.0-alpha.12

## 0.6.0-alpha.11

### Patch Changes

- Updated dependencies [[`f55c398`](https://github.com/mastra-ai/mastra/commit/f55c3987a16b9d75bfa0937ed64620e90a05be14), [`cb4a429`](https://github.com/mastra-ai/mastra/commit/cb4a429b757b7349d036057c95bf3ff8cb8189a8), [`0b26a1e`](https://github.com/mastra-ai/mastra/commit/0b26a1e3ada112b0d392d5f1c58f1db6a30fd0ae), [`0b26a1e`](https://github.com/mastra-ai/mastra/commit/0b26a1e3ada112b0d392d5f1c58f1db6a30fd0ae), [`aacb80c`](https://github.com/mastra-ai/mastra/commit/aacb80ce0ceb96e62b42b3f423ca1b35be4b5dac), [`71fb150`](https://github.com/mastra-ai/mastra/commit/71fb150e360afa63e8741e573666dddffe82cea3), [`5301b2c`](https://github.com/mastra-ai/mastra/commit/5301b2cd5154c80e25ec961d7a5dacc240112609), [`f46b776`](https://github.com/mastra-ai/mastra/commit/f46b776087e68002bfcce5da3f443c58db0dc2b7), [`6fa174c`](https://github.com/mastra-ai/mastra/commit/6fa174c9e310aa9ec29c24717c75a994464b5a06), [`a1b2b8b`](https://github.com/mastra-ai/mastra/commit/a1b2b8b82438885727ab55e37074e4b0d1c4c166), [`1d59fd5`](https://github.com/mastra-ai/mastra/commit/1d59fd5092900efc7f3211459f6581a9909c02b3), [`3ecac7a`](https://github.com/mastra-ai/mastra/commit/3ecac7a22287d88182c07d7cfdf99bca03d1e27a), [`5ef67db`](https://github.com/mastra-ai/mastra/commit/5ef67db6aeb1c82daf2c6e1961a37ca674fccf0b), [`5ef67db`](https://github.com/mastra-ai/mastra/commit/5ef67db6aeb1c82daf2c6e1961a37ca674fccf0b)]:
  - @mastra/core@1.92.0-alpha.11
  - @mastra/client-js@1.67.0-alpha.11
  - @mastra/pg@1.42.0-alpha.8
  - @mastra/libsql@1.36.0-alpha.7

## 0.6.0-alpha.10

### Minor Changes

- Use the hosted Knowledge pin budget for project-token apps. Upgrading raises the default from 500 to 2,000 tokens across all pinned pages. Changes apply on the next run after the scope cache refreshes (up to about 30 seconds). Local stores and older services still default to 500. ([#34172](https://github.com/mastra-ai/mastra/pull/34172))

  To keep the previous budget, set `pinnedContext: { maxTokens: 500 }` on `PlatformKnowledge`. An explicit token budget takes precedence over the hosted setting.

- Added `project.agentTeam` to read a project's agent team and manage it. A project has one team, and its guidance applies to the whole team. `get()` returns the guidance, every agent (managed agents with their connections and settings), and the groups of agents that can reach each other. You can also read and set the notes agents keep about each other with `getRelationshipNote()`, `listRelationshipNotes()` and `setRelationshipNote()`, and set the team guidance. ([#34097](https://github.com/mastra-ai/mastra/pull/34097))

  ```ts
  import { MastraProject } from '@mastra/platform';

  const project = new MastraProject();
  const { guidance, agents, components } = await project.agentTeam.get();
  const { own, about } = await project.agentTeam.listRelationshipNotes('triage');
  await project.agentTeam.setRelationshipNote('triage', 'billing', 'Hand refund questions to Billing.');
  await project.agentTeam.setGuidance('Escalate outages to on-call.');
  ```

### Patch Changes

- Updated dependencies [[`0f06e84`](https://github.com/mastra-ai/mastra/commit/0f06e842854f46569941537aa2f87e5c973f3eb0), [`823093f`](https://github.com/mastra-ai/mastra/commit/823093f2f4ad3d96b4582e0eb26281e281d580af), [`236d3f9`](https://github.com/mastra-ai/mastra/commit/236d3f9829301774615d73a201b8bf29400b020f), [`5a82aae`](https://github.com/mastra-ai/mastra/commit/5a82aae7807eb40f0181dfad8819dee354fef2d6), [`2b07e29`](https://github.com/mastra-ai/mastra/commit/2b07e290531a34d7877bd0c13ed88db1b1d94b86), [`9b4bb7d`](https://github.com/mastra-ai/mastra/commit/9b4bb7dc795cd4c59891448348b13bf51977c060), [`d98a50b`](https://github.com/mastra-ai/mastra/commit/d98a50b2dce824e493670a088481b4d5e53dae66), [`339a939`](https://github.com/mastra-ai/mastra/commit/339a939d3144f845884ffa20ef6626c5b7411b5a), [`8df87e8`](https://github.com/mastra-ai/mastra/commit/8df87e8441295f77c50628d4119a82e80aa88a45), [`f29fe03`](https://github.com/mastra-ai/mastra/commit/f29fe03f8157046c0c4c77b8cdf941c00c4e3d57), [`fdd1d2d`](https://github.com/mastra-ai/mastra/commit/fdd1d2d6716538dd7b185ab1eaae85d19f2b5254), [`c86aad2`](https://github.com/mastra-ai/mastra/commit/c86aad2c0be3d3d71802099f7f237f41c4fabf2e), [`2772dc2`](https://github.com/mastra-ai/mastra/commit/2772dc2de133adcde3febf3ebc4992a5f6f24c99), [`157425a`](https://github.com/mastra-ai/mastra/commit/157425a4cb4fd3247bcf4ae52441fd591b762879), [`d7ce95a`](https://github.com/mastra-ai/mastra/commit/d7ce95a763e560ad10639d827c43534f58d752d9), [`051bd55`](https://github.com/mastra-ai/mastra/commit/051bd5523c46330fa93a1319654f5b0d78c6321f), [`53d1439`](https://github.com/mastra-ai/mastra/commit/53d14394c85401f176af4ef2502bf5abf98a8f97), [`997586a`](https://github.com/mastra-ai/mastra/commit/997586a7126e7f3edcb86e2564a2bb10ebd23d55), [`ea93c63`](https://github.com/mastra-ai/mastra/commit/ea93c6399f56f17a0481447b40c2463cb6f55d44), [`da9c22b`](https://github.com/mastra-ai/mastra/commit/da9c22bd974d7ac1fd245645220f0497a97f9ab0), [`520b73e`](https://github.com/mastra-ai/mastra/commit/520b73ee6b774d1ab53c35a06767e9d2285ce3a6), [`4f59d91`](https://github.com/mastra-ai/mastra/commit/4f59d9121de1b7ef1536eb1f5f85150c999739a9), [`c803749`](https://github.com/mastra-ai/mastra/commit/c803749d7577628dd1f48549bcd7eac2f8d7eb55), [`827c228`](https://github.com/mastra-ai/mastra/commit/827c2282eca1a3afd4a7850862ab7306ab094b33), [`9650a0f`](https://github.com/mastra-ai/mastra/commit/9650a0f1a5986ccc1db7096c36236b9c3182e901), [`4668025`](https://github.com/mastra-ai/mastra/commit/4668025dc0903d645169a9790f576a80a449c3ac), [`d9beb82`](https://github.com/mastra-ai/mastra/commit/d9beb824a5b6cdc8bf5c16e14f25e5071dc21131), [`f12dc21`](https://github.com/mastra-ai/mastra/commit/f12dc218b26384f46b640fcf8eb64f71848e26c3), [`c985913`](https://github.com/mastra-ai/mastra/commit/c98591370bce09f0821a00eb9b5974886e5b819e), [`e9aac71`](https://github.com/mastra-ai/mastra/commit/e9aac71b17a276b0ba3538737fe42530470eca75), [`ba3f866`](https://github.com/mastra-ai/mastra/commit/ba3f866abb53494830d089f90ffce09c1683e9b9), [`c90fd85`](https://github.com/mastra-ai/mastra/commit/c90fd85293f40599ba78af037a6871a5cad96c2d), [`35e192c`](https://github.com/mastra-ai/mastra/commit/35e192cd1cb1030b39228edf5feb396a77fee11e), [`b861414`](https://github.com/mastra-ai/mastra/commit/b861414164c32cbd7bc1b06b833a4b9fbef568cc), [`7bd1fce`](https://github.com/mastra-ai/mastra/commit/7bd1fceff42ae97372a2c0bfed66cda638ac8d44), [`41cbad8`](https://github.com/mastra-ai/mastra/commit/41cbad871952c5723584a10c123e04413ea51117), [`f453c7e`](https://github.com/mastra-ai/mastra/commit/f453c7e02ca800ecd9b79efc369672f199afd987), [`e42c3a9`](https://github.com/mastra-ai/mastra/commit/e42c3a9fb180f72ccfd755bcf272ff1f238b5b7d), [`fbcc359`](https://github.com/mastra-ai/mastra/commit/fbcc359e993033a3f1580f8283feab642768ed9f), [`14b9e08`](https://github.com/mastra-ai/mastra/commit/14b9e08a9b74cc84fd90e8aeec156690070744e1), [`5298ca1`](https://github.com/mastra-ai/mastra/commit/5298ca15bef345fe401000f29d28bd916ba77aa6), [`aaf0582`](https://github.com/mastra-ai/mastra/commit/aaf0582482c3ae2e9f9d474082f348d4340f3fb7), [`f1a4cb1`](https://github.com/mastra-ai/mastra/commit/f1a4cb14edbd8336f458227e130496410308fdf4)]:
  - @mastra/core@1.92.0-alpha.10
  - @mastra/pg@1.42.0-alpha.7
  - @mastra/client-js@1.67.0-alpha.10
  - @mastra/connect@1.7.2-alpha.1
  - @mastra/libsql@1.36.0-alpha.7

## 0.6.0-alpha.9

### Patch Changes

- Updated dependencies [[`0476b34`](https://github.com/mastra-ai/mastra/commit/0476b34f2a02e878ca9bffefc0a2e587c3da07cb), [`89c1c35`](https://github.com/mastra-ai/mastra/commit/89c1c35f175a77e782af0bb13e9117bc188637d5), [`1191a39`](https://github.com/mastra-ai/mastra/commit/1191a39690676e4fd0df9c2179a7f13a02a822ed), [`73b5127`](https://github.com/mastra-ai/mastra/commit/73b5127192192bbd847324955e8a755f911eaedd), [`cdbed79`](https://github.com/mastra-ai/mastra/commit/cdbed79a244648988a10184dec4b88b34883a284), [`2429bb9`](https://github.com/mastra-ai/mastra/commit/2429bb9935ba6c097065aee8ef4e6ba3d37d4388)]:
  - @mastra/core@1.92.0-alpha.9
  - @mastra/platform-workspace@2.2.1-alpha.1
  - @mastra/libsql@1.36.0-alpha.7
  - @mastra/client-js@1.67.0-alpha.9

## 0.6.0-alpha.8

### Minor Changes

- Filter Knowledge pages by exact top-level `properties` in `listPages` and `searchPages`. Use an empty query to match properties alone. This search requires both values: ([#34086](https://github.com/mastra-ai/mastra/pull/34086))

  ```ts
  await knowledge.searchPages({ query: '', read: 'all', properties: { status: 'open', threadId: 't1' } });
  ```

  The `knowledge_search` tool accepts `pageProperties` separately from its sequence item `properties` filter.

### Patch Changes

- Updated dependencies [[`93186c7`](https://github.com/mastra-ai/mastra/commit/93186c79ed2bd08121ae3b597158da1455cb5f16), [`62686bf`](https://github.com/mastra-ai/mastra/commit/62686bfe5d039137f5e3f9306a2d19b16e446730), [`01d1ba5`](https://github.com/mastra-ai/mastra/commit/01d1ba5215eff3bfb6e46f8be9c67c04871ea99d), [`9e629f3`](https://github.com/mastra-ai/mastra/commit/9e629f3bb48fffad98bcdfa81c9267ccda866adb)]:
  - @mastra/core@1.92.0-alpha.8
  - @mastra/pg@1.42.0-alpha.6
  - @mastra/libsql@1.36.0-alpha.7
  - @mastra/client-js@1.67.0-alpha.8

## 0.6.0-alpha.7

### Patch Changes

- Updated dependencies [[`7c6156e`](https://github.com/mastra-ai/mastra/commit/7c6156e34b097c1bcfc70e801663b1f5feba9a8f), [`05852f6`](https://github.com/mastra-ai/mastra/commit/05852f67f17e4f14a3544d65af4f7feb52600aa9), [`ce654f1`](https://github.com/mastra-ai/mastra/commit/ce654f18ebd5668d0e288d72629905898d3ffb86), [`35d3300`](https://github.com/mastra-ai/mastra/commit/35d3300934aa922020472d971d916aa99cd863f8), [`7e8f030`](https://github.com/mastra-ai/mastra/commit/7e8f03099fb2df723f43233fe7e44009d188115c)]:
  - @mastra/core@1.92.0-alpha.7
  - @mastra/client-js@1.67.0-alpha.7
  - @mastra/libsql@1.36.0-alpha.6

## 0.6.0-alpha.6

### Patch Changes

- Updated dependencies [[`ce324e9`](https://github.com/mastra-ai/mastra/commit/ce324e933194467bb703b6dc26c7de09962cccaf), [`be820d4`](https://github.com/mastra-ai/mastra/commit/be820d4b0979aa3ec1da78f06148b702f16fdf51), [`d6c64de`](https://github.com/mastra-ai/mastra/commit/d6c64de6ca1d540daa03ff5272733c93cd600e23), [`e88824d`](https://github.com/mastra-ai/mastra/commit/e88824d2abe86cb6d28138ad90b1c5d862331d0b), [`a87d822`](https://github.com/mastra-ai/mastra/commit/a87d822e46e6a22de22f02e169c7c877bfdd782a), [`0f55ccb`](https://github.com/mastra-ai/mastra/commit/0f55ccb8b6a4b83561dcd97eec7123e4a6095dbd), [`f3cc1e5`](https://github.com/mastra-ai/mastra/commit/f3cc1e582848a1251a5f6a4f3ccbc447e17df839), [`22c0056`](https://github.com/mastra-ai/mastra/commit/22c00563ae5289e788f27e323b8ad622e5e292c0)]:
  - @mastra/core@1.92.0-alpha.6
  - @mastra/client-js@1.67.0-alpha.6
  - @mastra/libsql@1.36.0-alpha.6

## 0.6.0-alpha.5

### Patch Changes

- Updated dependencies [[`2471ff7`](https://github.com/mastra-ai/mastra/commit/2471ff73f040f53c0fc7ebcfaf8f8a3d34f7647d), [`32a8dd9`](https://github.com/mastra-ai/mastra/commit/32a8dd91cca18d23599df3ca19c4faab128301b0), [`54b4cd4`](https://github.com/mastra-ai/mastra/commit/54b4cd4a74fab55d495ab9aab039b486197c170d), [`8e2b4e7`](https://github.com/mastra-ai/mastra/commit/8e2b4e7e13b242c457314d31706d159d95a4beff), [`6b459e8`](https://github.com/mastra-ai/mastra/commit/6b459e8b5f8cf6c85a99a66f4ee972847dc33279), [`5859db7`](https://github.com/mastra-ai/mastra/commit/5859db7ac00644491721074566deb2d6bb3fbef6), [`bb6140c`](https://github.com/mastra-ai/mastra/commit/bb6140c7d8314b2ceb1895860465c1089333ea31), [`4c3aabe`](https://github.com/mastra-ai/mastra/commit/4c3aabecd8d80f6402909619c186f808a6d5e55f), [`229f47c`](https://github.com/mastra-ai/mastra/commit/229f47c308b4567edf6fa053c97ccc9eee8ea1c1)]:
  - @mastra/core@1.92.0-alpha.5
  - @mastra/platform-workspace@2.2.1-alpha.0
  - @mastra/pg@1.42.0-alpha.5
  - @mastra/libsql@1.36.0-alpha.5
  - @mastra/client-js@1.67.0-alpha.5

## 0.6.0-alpha.4

### Patch Changes

- `PlatformKnowledge` now sends page properties in the existing create, update and move requests. Page lookups return the properties and schema binding in one request. Date-shaped JSON in properties stays unchanged. ([#33944](https://github.com/mastra-ai/mastra/pull/33944))
- Updated dependencies [[`a1ead48`](https://github.com/mastra-ai/mastra/commit/a1ead487f053cd59b82f494082b21b2e25179d6c), [`13b529c`](https://github.com/mastra-ai/mastra/commit/13b529c8e3d53546a483927831f6a20f71c1d161), [`bff3caf`](https://github.com/mastra-ai/mastra/commit/bff3cafb9fd454c9492e4b79e480bda84afb6036), [`cf1282a`](https://github.com/mastra-ai/mastra/commit/cf1282a1659b4b7ca84dd8f17a46eb0615895652), [`3406d56`](https://github.com/mastra-ai/mastra/commit/3406d5652f8cbfbdd0cceeca6c5edcecc7ce442a), [`1920a8c`](https://github.com/mastra-ai/mastra/commit/1920a8cd5c38d1d293c3f84d452901dad43b86fb), [`6745d20`](https://github.com/mastra-ai/mastra/commit/6745d20b23b363cba6a690d94abe25523cb1057b), [`440c5be`](https://github.com/mastra-ai/mastra/commit/440c5be411bd813cc24918cda448a1df51d39132), [`b28c443`](https://github.com/mastra-ai/mastra/commit/b28c443d3ee9b34e2e3a6e18ce2a40b261e6bdd9), [`0317ab8`](https://github.com/mastra-ai/mastra/commit/0317ab858045356a8581e6ca306c9eb17f053eb3), [`7bd94e0`](https://github.com/mastra-ai/mastra/commit/7bd94e0e5733ec8fbc8043832043c8a280afc30e)]:
  - @mastra/core@1.92.0-alpha.4
  - @mastra/pg@1.42.0-alpha.4
  - @mastra/libsql@1.36.0-alpha.4
  - @mastra/client-js@1.67.0-alpha.4

## 0.6.0-alpha.3

### Patch Changes

- Updated dependencies [[`a903b9d`](https://github.com/mastra-ai/mastra/commit/a903b9d94623587c5d0c89a49ba930f1d441e032), [`e6a46fa`](https://github.com/mastra-ai/mastra/commit/e6a46fabee375fe45e24d8db276f2a6463fe41a5), [`54666df`](https://github.com/mastra-ai/mastra/commit/54666df01889252ba76a47c6e2581a10161df290), [`631294a`](https://github.com/mastra-ai/mastra/commit/631294afe782fd8a04022cd6ad7fc61507bee676), [`58b26b1`](https://github.com/mastra-ai/mastra/commit/58b26b1e4272943233759c4fd8d7be6b0df94505), [`e5f9341`](https://github.com/mastra-ai/mastra/commit/e5f93418a0e437b6e59b88ae496730bd1db197d3), [`f6cdeab`](https://github.com/mastra-ai/mastra/commit/f6cdeab2472d0ffa4718a20870cc5fc1cf906afb), [`20c229f`](https://github.com/mastra-ai/mastra/commit/20c229fd08277d9d0e51991983448e2d15d5bdcf), [`2dae48d`](https://github.com/mastra-ai/mastra/commit/2dae48d477cebed4ceffa26ba0032b957b4035b4), [`7e29d72`](https://github.com/mastra-ai/mastra/commit/7e29d72cbe009cbda52de55fc366327cf90f2963), [`0d28026`](https://github.com/mastra-ai/mastra/commit/0d28026c0795defac952c983a47733c5b06e8580), [`916971d`](https://github.com/mastra-ai/mastra/commit/916971dd6f0c243e09939118068f12917c3eead7), [`85d90a9`](https://github.com/mastra-ai/mastra/commit/85d90a9151a447ff6d382fbf5f707adb41be65af), [`7ba23ac`](https://github.com/mastra-ai/mastra/commit/7ba23acfa729dd8b50be832cff50a3ad807b5de5), [`4615e9b`](https://github.com/mastra-ai/mastra/commit/4615e9b0847f74c75996ae7300608d6d2eb96f21), [`65f2498`](https://github.com/mastra-ai/mastra/commit/65f249844594b40d7ca7935fbe63430935bd83a3), [`0acaef9`](https://github.com/mastra-ai/mastra/commit/0acaef95b6bc87404a68100831a3e2e8dd55b8b1), [`4a200f6`](https://github.com/mastra-ai/mastra/commit/4a200f6341c1f88ffd110cc164d94b29ea60c0db), [`0370bdb`](https://github.com/mastra-ai/mastra/commit/0370bdbeaee9109e37c0aa41d3609caf669430de), [`0e18b5d`](https://github.com/mastra-ai/mastra/commit/0e18b5d4902bdee88fb9fc08822c238bdf6a3e0c)]:
  - @mastra/core@1.92.0-alpha.3
  - @mastra/pg@1.42.0-alpha.3
  - @mastra/libsql@1.36.0-alpha.3
  - @mastra/client-js@1.67.0-alpha.3

## 0.6.0-alpha.2

### Minor Changes

- Hosted Knowledge importers with a `replay` method can re-read selected refused records without moving their cursor. Update both packages and redeploy the app to advertise support. If `replay` is a class field instead of a method, declare `static readonly supportsReplay = true` on the importer. ([#33935](https://github.com/mastra-ai/mastra/pull/33935))

- Use an app token to run `PlatformKnowledge` with an agent’s current grants on a compatible service. Pass it instead of `accessToken`. Raw storage and importer administration are unavailable in this mode. ([#33906](https://github.com/mastra-ai/mastra/pull/33906))

  ```ts
  const knowledge = new PlatformKnowledge({ instanceId, appToken: process.env.KNOWLEDGE_APP_TOKEN });
  await knowledge.searchPages({ query: 'maritime', read: 'all' });
  ```

  Set `pinnedContext: true` to deliver pins the app token can read to agents with Memory. Delivery defaults to off and does not add a pin-write tool.

  The server limits reads to the agent’s grants even when `read` is `'all'`. Use `knowledge.writeSequenceItems` or `knowledge.sequences.upsertItems` for guarded sequence writes.

  Pass concrete addresses in `scopes` with `appToken` to narrow a run. Omit `scopes` for all current grants or pass `[]` for none. The service rejects the whole selection if any scope is outside those grants.

- Added client negotiation for structured Knowledge pages. The client requires a response confirming support before advertising the capability. ([#33201](https://github.com/mastra-ai/mastra/pull/33201))

### Patch Changes

- Updated dependencies [[`d388b35`](https://github.com/mastra-ai/mastra/commit/d388b359e9960fc0b1db41be0d65cba3b6fb0fce), [`55a9d8f`](https://github.com/mastra-ai/mastra/commit/55a9d8f212c7986d98ac788e3544e4eb197c0ac8), [`55a9d8f`](https://github.com/mastra-ai/mastra/commit/55a9d8f212c7986d98ac788e3544e4eb197c0ac8), [`55a9d8f`](https://github.com/mastra-ai/mastra/commit/55a9d8f212c7986d98ac788e3544e4eb197c0ac8), [`55a9d8f`](https://github.com/mastra-ai/mastra/commit/55a9d8f212c7986d98ac788e3544e4eb197c0ac8), [`89148aa`](https://github.com/mastra-ai/mastra/commit/89148aae999bcfa2d479ba62ae53e5ec0737690e), [`bed94e8`](https://github.com/mastra-ai/mastra/commit/bed94e87c0ead532cc6d258cff61625618eddea7), [`0cefe2c`](https://github.com/mastra-ai/mastra/commit/0cefe2c47a07064cf688f8c4d5ce74d9ab1133ef), [`f65609e`](https://github.com/mastra-ai/mastra/commit/f65609e579e87de38a29dd395f23a3fb93b7bea7), [`55a9d8f`](https://github.com/mastra-ai/mastra/commit/55a9d8f212c7986d98ac788e3544e4eb197c0ac8), [`a7e6614`](https://github.com/mastra-ai/mastra/commit/a7e6614cbc58bd2a8167dab2bd3caff41fd7c249), [`55a9d8f`](https://github.com/mastra-ai/mastra/commit/55a9d8f212c7986d98ac788e3544e4eb197c0ac8)]:
  - @mastra/core@1.92.0-alpha.2
  - @mastra/client-js@1.67.0-alpha.2
  - @mastra/pg@1.42.0-alpha.2
  - @mastra/libsql@1.36.0-alpha.2

## 0.5.2-alpha.1

### Patch Changes

- Refuse filtered or paged Knowledge item searches when the hosted service lacks support, instead of returning unfiltered or repeated results. ([#33832](https://github.com/mastra-ai/mastra/pull/33832))

- Fixed `PlatformKnowledge` sequence upserts. A compatible service now locks the page and sequence together and checks the current schema before writing the batch. Older services report the operation as unsupported. ([#33796](https://github.com/mastra-ai/mastra/pull/33796))

  ```ts
  const storage = await knowledge.getStorage();
  await storage.sequences!.upsertItems({
    sequenceId: pageId,
    items: [
      {
        externalId: 'edition-1',
        occurredAt: new Date('2026-01-01'),
        body: 'First edition',
        writtenBy: 'host',
        resolvedSchema: null,
      },
    ],
  });
  ```

- Log failed Knowledge importer receipts with the run ID and failure code in the deployed app. Log the run ID when the app cannot report completion. ([#33837](https://github.com/mastra-ai/mastra/pull/33837))
- Updated dependencies [[`c47905c`](https://github.com/mastra-ai/mastra/commit/c47905c0007e14307e316c16bf1df127b862f688), [`174f0b8`](https://github.com/mastra-ai/mastra/commit/174f0b83fd6fe02931ee2749ea656f73d8aa430d), [`5a07b01`](https://github.com/mastra-ai/mastra/commit/5a07b017c9bd1b33bd39671aceafc0f062e9523c), [`b3e96d3`](https://github.com/mastra-ai/mastra/commit/b3e96d3c718da282c91923592943b3946e7b1a15), [`e792451`](https://github.com/mastra-ai/mastra/commit/e7924517826b0a45a60505e86e7f4051e505728e), [`1cd63bc`](https://github.com/mastra-ai/mastra/commit/1cd63bccbbc5c51e55ac733629b3003ce9fbd4e4), [`1977d8b`](https://github.com/mastra-ai/mastra/commit/1977d8bf8c02dc21bcc8934f3d080c6ff2343e0f), [`9e7b5bd`](https://github.com/mastra-ai/mastra/commit/9e7b5bdb6844228889313871bbe9e5a59b145bc9), [`5a07b01`](https://github.com/mastra-ai/mastra/commit/5a07b017c9bd1b33bd39671aceafc0f062e9523c), [`4dd5b80`](https://github.com/mastra-ai/mastra/commit/4dd5b80059adee97912cb1bf8f85a0e9cdf7d537), [`6f696ff`](https://github.com/mastra-ai/mastra/commit/6f696ff6211b67611066f6a6d4bf6514ccb43430), [`1977d8b`](https://github.com/mastra-ai/mastra/commit/1977d8bf8c02dc21bcc8934f3d080c6ff2343e0f)]:
  - @mastra/core@1.92.0-alpha.1
  - @mastra/pg@1.42.0-alpha.1
  - @mastra/libsql@1.36.0-alpha.1
  - @mastra/client-js@1.66.2-alpha.1
  - @mastra/connect@1.7.2-alpha.0

## 0.5.2-alpha.0

### Patch Changes

- Updated dependencies [[`dc5aa11`](https://github.com/mastra-ai/mastra/commit/dc5aa115ffb7ae2e3e8fe32ce600bf0da4db627a), [`626caaa`](https://github.com/mastra-ai/mastra/commit/626caaaa16e4b50d731a8f3b3b00e15306292e33), [`626caaa`](https://github.com/mastra-ai/mastra/commit/626caaaa16e4b50d731a8f3b3b00e15306292e33), [`2e1c7ac`](https://github.com/mastra-ai/mastra/commit/2e1c7accf47f9559aadec46bf11fbe4a24c1ca15), [`fde1399`](https://github.com/mastra-ai/mastra/commit/fde13992e3124342e90e2658b05f8508999d6cd4), [`e032722`](https://github.com/mastra-ai/mastra/commit/e032722c8ef0838d27ffe8d7486bd2ac03cf4753), [`626caaa`](https://github.com/mastra-ai/mastra/commit/626caaaa16e4b50d731a8f3b3b00e15306292e33), [`76d964a`](https://github.com/mastra-ai/mastra/commit/76d964a2f81a272a91fd511d619847f166428d39), [`cc96d62`](https://github.com/mastra-ai/mastra/commit/cc96d623e91996af4b8cdb756d3a7ebccfd097c1), [`01428fd`](https://github.com/mastra-ai/mastra/commit/01428fd0e1ebc075f1f66dd4442fd12d64cd9f0c)]:
  - @mastra/core@1.92.0-alpha.0
  - @mastra/pg@1.41.2-alpha.0
  - @mastra/libsql@1.35.2-alpha.0
  - @mastra/client-js@1.66.2-alpha.0

## 0.5.1

### Patch Changes

- Updated dependencies [[`3f4944c`](https://github.com/mastra-ai/mastra/commit/3f4944c1d1bca7e0ab2d423a314cadc55727132e), [`f63bad7`](https://github.com/mastra-ai/mastra/commit/f63bad79a5772d96604619c6aa208d42b098f9da), [`b29f5e4`](https://github.com/mastra-ai/mastra/commit/b29f5e4236f5cb6d31bb0206513df42d6dba1507), [`01eddb4`](https://github.com/mastra-ai/mastra/commit/01eddb4fe5018acd059f685fe05e1c1f679b3569), [`da701af`](https://github.com/mastra-ai/mastra/commit/da701afe4150ecbbc440aea4f20712ab70a183d8), [`7bbf6be`](https://github.com/mastra-ai/mastra/commit/7bbf6befed8747e160814fed1706a318177c9955), [`f92de77`](https://github.com/mastra-ai/mastra/commit/f92de778d9ca44a50136af4242ec7ae671677a2f), [`9023e55`](https://github.com/mastra-ai/mastra/commit/9023e55e7426d959b0e77d26159e2a6b7bcf127e), [`34c54f3`](https://github.com/mastra-ai/mastra/commit/34c54f3453f45f70ce1561d08c0af98f32040647), [`785e369`](https://github.com/mastra-ai/mastra/commit/785e3696b48ebb3d42bb92aff20941ba4061ce94), [`77f2b31`](https://github.com/mastra-ai/mastra/commit/77f2b31f09d62ad6444a097681c9285dba8502fc), [`1b4025c`](https://github.com/mastra-ai/mastra/commit/1b4025c99b9c199eb36a437c0eec0f7296c29687), [`1b4025c`](https://github.com/mastra-ai/mastra/commit/1b4025c99b9c199eb36a437c0eec0f7296c29687), [`1b4025c`](https://github.com/mastra-ai/mastra/commit/1b4025c99b9c199eb36a437c0eec0f7296c29687), [`758cf61`](https://github.com/mastra-ai/mastra/commit/758cf61beb2bdaa7f4b67d7f0fe770562e15f3f0), [`7434df9`](https://github.com/mastra-ai/mastra/commit/7434df9bc09f84002c88f5ff05e23275d3c3815b)]:
  - @mastra/core@1.91.0
  - @mastra/platform-workspace@2.2.0
  - @mastra/libsql@1.35.1
  - @mastra/pg@1.41.1
  - @mastra/client-js@1.66.1
  - @mastra/connect@1.7.1

## 0.5.1-alpha.1

### Patch Changes

- Updated dependencies [[`f92de77`](https://github.com/mastra-ai/mastra/commit/f92de778d9ca44a50136af4242ec7ae671677a2f), [`785e369`](https://github.com/mastra-ai/mastra/commit/785e3696b48ebb3d42bb92aff20941ba4061ce94), [`1b4025c`](https://github.com/mastra-ai/mastra/commit/1b4025c99b9c199eb36a437c0eec0f7296c29687), [`1b4025c`](https://github.com/mastra-ai/mastra/commit/1b4025c99b9c199eb36a437c0eec0f7296c29687), [`1b4025c`](https://github.com/mastra-ai/mastra/commit/1b4025c99b9c199eb36a437c0eec0f7296c29687), [`758cf61`](https://github.com/mastra-ai/mastra/commit/758cf61beb2bdaa7f4b67d7f0fe770562e15f3f0), [`7434df9`](https://github.com/mastra-ai/mastra/commit/7434df9bc09f84002c88f5ff05e23275d3c3815b)]:
  - @mastra/core@1.91.0-alpha.1
  - @mastra/libsql@1.35.1-alpha.0
  - @mastra/pg@1.41.1-alpha.0
  - @mastra/client-js@1.66.1-alpha.1

## 0.5.1-alpha.0

### Patch Changes

- Updated dependencies [[`3f4944c`](https://github.com/mastra-ai/mastra/commit/3f4944c1d1bca7e0ab2d423a314cadc55727132e), [`f63bad7`](https://github.com/mastra-ai/mastra/commit/f63bad79a5772d96604619c6aa208d42b098f9da), [`b29f5e4`](https://github.com/mastra-ai/mastra/commit/b29f5e4236f5cb6d31bb0206513df42d6dba1507), [`01eddb4`](https://github.com/mastra-ai/mastra/commit/01eddb4fe5018acd059f685fe05e1c1f679b3569), [`da701af`](https://github.com/mastra-ai/mastra/commit/da701afe4150ecbbc440aea4f20712ab70a183d8), [`7bbf6be`](https://github.com/mastra-ai/mastra/commit/7bbf6befed8747e160814fed1706a318177c9955), [`6671dad`](https://github.com/mastra-ai/mastra/commit/6671dad3b3aafaf397278aafa19192c5f0907778), [`9023e55`](https://github.com/mastra-ai/mastra/commit/9023e55e7426d959b0e77d26159e2a6b7bcf127e), [`34c54f3`](https://github.com/mastra-ai/mastra/commit/34c54f3453f45f70ce1561d08c0af98f32040647), [`77f2b31`](https://github.com/mastra-ai/mastra/commit/77f2b31f09d62ad6444a097681c9285dba8502fc)]:
  - @mastra/core@1.91.0-alpha.0
  - @mastra/platform-workspace@2.2.0-alpha.0
  - @mastra/client-js@1.66.1-alpha.0
  - @mastra/libsql@1.35.0
  - @mastra/connect@1.7.1-alpha.0

## 0.5.0

### Minor Changes

- Share browser login, token verification and exchange, and organization listing through `@mastra/platform/auth`. Hosts own credential storage. The CLI continues using `~/.mastra/credentials.json`. ([#33187](https://github.com/mastra-ai/mastra/pull/33187))

  ```ts
  import { startBrowserLogin, listOrganizations } from '@mastra/platform/auth';

  const login = await startBrowserLogin({ openBrowser: false });
  console.log('Sign in at', login.url);
  const { token } = await login.credentials;
  const organizations = await listOrganizations(token);
  ```

- Added `project.getDatasetsStorage()` and `project.getExperimentsStorage()`, storage domains that store your own Mastra app's datasets and experiments in a Mastra platform project. Add both to a composite store, and your app's datasets manager, `startExperiment`, and Studio work as with a local store, while the rows live in the project where your team sees them. ([#33314](https://github.com/mastra-ai/mastra/pull/33314))

  ```ts
  import { MastraProject } from '@mastra/platform';

  const project = new MastraProject();

  export const mastra = new Mastra({
    storage: new MastraCompositeStore({
      id: 'storage',
      default: new LibSQLStore({ id: 'local', url: 'file:./mastra.db' }),
      domains: { datasets: project.getDatasetsStorage(), experiments: project.getExperimentsStorage() },
    }),
  });
  ```

  Platform failures throw `PlatformDatasetsStorageError` with the failed call, status, and whether repeating it is safe. Calls are retried only when that can't duplicate a write. Large imports are sent in chunks of up to 500 items, and a failure partway through throws `PlatformDatasetsStorageBatchError` with how many items were saved.

- Added `scoreFailures` to the result of `PlatformDataset.submitExperimentResult()`. When the Platform saves the result but can't confirm its scores were stored (for example, the organization is paused on quota), the call now resolves with the row currently stored for that item and attempt and lists every scorer submitted in that call in `scoreFailures`. If another submission for the same item and attempt replaced the row in the meantime, the returned row is that submission's. Before, it threw an error even though the result was saved. Some of those scores may have been stored. Resubmitting the result sends the same score IDs. ([#33068](https://github.com/mastra-ai/mastra/pull/33068))

  **Before**

  ```ts
  try {
    await dataset.submitExperimentResult({ experimentId, itemId, output, scores, completedAt: new Date() });
  } catch (error) {
    // MastraPlatformError with status 502, although the result was saved
  }
  ```

  **After**

  ```ts
  const { scoreFailures } = await dataset.submitExperimentResult({
    experimentId,
    itemId,
    output,
    scores,
    completedAt: new Date(),
  });
  if (scoreFailures.length > 0) {
    // Resubmit to retry the scores, or report them
  }
  ```

### Patch Changes

- Fixed a bug that hid suspended tools and pending approvals when users reopened a thread saved by `PlatformMemory`. ([#33678](https://github.com/mastra-ai/mastra/pull/33678))

- Enable Knowledge activity date ranges and oldest-first pagination on compatible hosted services. Refuse unsupported ranges instead of returning unfiltered activity. ([#33546](https://github.com/mastra-ai/mastra/pull/33546))

- Allow hosted Knowledge scopes with parent-dependent access rules to check placement atomically. Guarded placement stays unavailable until the service supports the parent check. ([#33542](https://github.com/mastra-ai/mastra/pull/33542))

- Added experimental atomic Knowledge index records to storage contract 5. Schema 4 stays compatible. MongoDB requires transactions. Hosted clients cannot edit index records. ([#33624](https://github.com/mastra-ai/mastra/pull/33624))

- Browser recording types now include `hls`, so `browsers.capabilities()` and `browsers.recordings()` results can report HLS recordings in `recording.formats` and `format`. ([#32887](https://github.com/mastra-ai/mastra/pull/32887))

  If your code handles every recording format exhaustively, add an `hls` case:

  ```ts
  const labels: Record<PlatformBrowserRecording['format'], string> = {
    mp4: 'Video',
    rrweb: 'Session replay',
    hls: 'HLS stream',
  };
  ```

- Fixed `knowledge_page` writes through `PlatformKnowledge` failing with "does not expose getPage" when a page linked to something that doesn't exist yet, had a key, or was created at a nested path. A link to a keyed page that is written before that page exists now resolves once the page is created. Fixes [#33654](https://github.com/mastra-ai/mastra/issues/33654). ([#33687](https://github.com/mastra-ai/mastra/pull/33687))

- PlatformKnowledge now reads item links and the instance's property schemas from the hosted Knowledge service. Pages show the sequence items that link to them, and agents resolve property schemas from the instance config, not only the ones importers saved. Against a service that doesn't have these operations yet, item links read as none and schemas come from importers, as before. ([#33537](https://github.com/mastra-ai/mastra/pull/33537))

- `PlatformKnowledge` can delete Knowledge scopes. Each deletion chunk goes to the Knowledge service as one operation, which runs it in its own transaction. A service that doesn't serve it reports scope deletion as unsupported, and an over-limit scope fails with `KnowledgeScopeDeleteTooLargeError`. ([#33562](https://github.com/mastra-ai/mastra/pull/33562))

- `PlatformKnowledge` now supports Knowledge sequences. Agents connected through it can create sequence pages and append, edit, remove and read sequence items. Sequence reads go to the Knowledge service. Sequence page creation and item writes go as one service operation each, and the service runs them in its own transaction. Raw sequence writes and locks are never sent. Against a service that doesn't offer sequence operations yet, reads list no items as before, and writes are refused as unsupported. ([#33537](https://github.com/mastra-ai/mastra/pull/33537))

- Updated dependencies [[`8995f47`](https://github.com/mastra-ai/mastra/commit/8995f4738eb62f5162e4ae5d3fe60c1aa44a8667), [`3e8793c`](https://github.com/mastra-ai/mastra/commit/3e8793c95ea4c9a4938732bde9247ff98cf5fddd), [`7e2ff1e`](https://github.com/mastra-ai/mastra/commit/7e2ff1e17b83d7cd5370c82db711d6a82dc13fb3), [`7790e0d`](https://github.com/mastra-ai/mastra/commit/7790e0dc9d5d7cf5a01f7274a8bfb199e1242487), [`e42ab85`](https://github.com/mastra-ai/mastra/commit/e42ab856680c48065b0780ed3ea33b07e529aefc), [`7f57c26`](https://github.com/mastra-ai/mastra/commit/7f57c2671c02f5055f562cea8d332bd88d01ef3d), [`7e2ff1e`](https://github.com/mastra-ai/mastra/commit/7e2ff1e17b83d7cd5370c82db711d6a82dc13fb3), [`284926d`](https://github.com/mastra-ai/mastra/commit/284926d9dc600f0fffbf0f2f419fa9f6822c1911), [`cd2103f`](https://github.com/mastra-ai/mastra/commit/cd2103ffa901daaff27a278872a17e694f82ceae), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`73f7a65`](https://github.com/mastra-ai/mastra/commit/73f7a65043848a50298f55a0405648cc8985ac84), [`78e6ad5`](https://github.com/mastra-ai/mastra/commit/78e6ad57ad9baebb571a4c12467b4e19e79e0364), [`8e97bc9`](https://github.com/mastra-ai/mastra/commit/8e97bc9e21658c9cbb997aeb147585786156debb), [`2167f81`](https://github.com/mastra-ai/mastra/commit/2167f813bb648336efb57ebc4ddffa81df061631), [`8383fd6`](https://github.com/mastra-ai/mastra/commit/8383fd648df0dfa9c7eca139dd62e205d0264afd), [`3e275c2`](https://github.com/mastra-ai/mastra/commit/3e275c22ef94c6fc5e2ec13c6bc6310dea7c98c9), [`5a0a37e`](https://github.com/mastra-ai/mastra/commit/5a0a37e92473ebfe2b1b8cd3cf3947f17a21b4fd), [`5af1621`](https://github.com/mastra-ai/mastra/commit/5af1621eb0d99f8f026e6a0c197206feff9425c9), [`5f72847`](https://github.com/mastra-ai/mastra/commit/5f72847d779f9cf1a0ea7d59c050e82be0d1c6fd), [`7da21fc`](https://github.com/mastra-ai/mastra/commit/7da21fc083f8be6472816e3caab3c73a9f192bd2), [`64845ee`](https://github.com/mastra-ai/mastra/commit/64845eec2c7030f555f538a255acdf33d1249351), [`460082d`](https://github.com/mastra-ai/mastra/commit/460082dfc918ab9c1070e92e51c8e7e6e5b42c92), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`68b1895`](https://github.com/mastra-ai/mastra/commit/68b1895dced54146194e29ff1ea7b88f916eebc0), [`da96085`](https://github.com/mastra-ai/mastra/commit/da9608579e537bf6f72d33d159d8ba03e0a50159), [`d6483bc`](https://github.com/mastra-ai/mastra/commit/d6483bc2c32112007fb3e6f5a84ac82fdee57220), [`f4d8afc`](https://github.com/mastra-ai/mastra/commit/f4d8afc5dd9693dd0bd220fc7b660693187fced3), [`7c6a095`](https://github.com/mastra-ai/mastra/commit/7c6a095d3f5319525d23f3e68fb94b0970ba9354), [`a1ccd37`](https://github.com/mastra-ai/mastra/commit/a1ccd37e39b94337e8b879fa476b2e2444d284ea), [`2c25762`](https://github.com/mastra-ai/mastra/commit/2c25762d15fb7e8ccdccc6a97a1837d0f56283f1), [`b5f7067`](https://github.com/mastra-ai/mastra/commit/b5f7067cba0e200366ed2b7cfaf6e85c65ac9d85), [`f09c626`](https://github.com/mastra-ai/mastra/commit/f09c626c5bf7c3441c799ff80cb0822de2da70b4), [`ea1d441`](https://github.com/mastra-ai/mastra/commit/ea1d441622cdb25234e842c49c2a658c9f8a5d99), [`ed82ff6`](https://github.com/mastra-ai/mastra/commit/ed82ff6b703fca0e1c043c9afdfe96b2cde9ee9d), [`bb64b73`](https://github.com/mastra-ai/mastra/commit/bb64b730a846e9dca806db5dd68b678f6be33855), [`8f200bc`](https://github.com/mastra-ai/mastra/commit/8f200bc7fdd3eac3f3097f496654b52fac2c6536), [`cebd085`](https://github.com/mastra-ai/mastra/commit/cebd0853c05b7c2d450f72660336795d700d3682), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`bd4396f`](https://github.com/mastra-ai/mastra/commit/bd4396f60bf3d7f7cbef7756ad0df406f762cc8f), [`03ce4e0`](https://github.com/mastra-ai/mastra/commit/03ce4e0d9799dbac6780067312cefdb615556bea), [`17e4a4a`](https://github.com/mastra-ai/mastra/commit/17e4a4a5aaef5eb19d28e376693baf9cfd2d7f59), [`57dd621`](https://github.com/mastra-ai/mastra/commit/57dd621ec829848148b1d405535a115f757b4332), [`b2f4b89`](https://github.com/mastra-ai/mastra/commit/b2f4b89f356cc08b43293a7f3a7d81e75356b4b2), [`71aa24b`](https://github.com/mastra-ai/mastra/commit/71aa24b60e08550977ad38fad4d0370db2200e96), [`3d60a7c`](https://github.com/mastra-ai/mastra/commit/3d60a7ceac928e9f871b52e7380cb38d6c887404), [`07f43bd`](https://github.com/mastra-ai/mastra/commit/07f43bd7e84e57101d84143b5cdbefef8a87dedf), [`c004905`](https://github.com/mastra-ai/mastra/commit/c0049055e2aaa4e14e49fe6acb620447894ebb6e), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`754a8b2`](https://github.com/mastra-ai/mastra/commit/754a8b209369805b488373fac5124fad7a4e1d2c), [`622792b`](https://github.com/mastra-ai/mastra/commit/622792bb815cd5a1cae17e5138f6713f3e61802d), [`e55902d`](https://github.com/mastra-ai/mastra/commit/e55902d4f350d289430176940ba767f488c796d7), [`aa5aa68`](https://github.com/mastra-ai/mastra/commit/aa5aa68c48f75f9dfef983bc0f731168511548be), [`aa5aa68`](https://github.com/mastra-ai/mastra/commit/aa5aa68c48f75f9dfef983bc0f731168511548be), [`aa5aa68`](https://github.com/mastra-ai/mastra/commit/aa5aa68c48f75f9dfef983bc0f731168511548be), [`bb7db14`](https://github.com/mastra-ai/mastra/commit/bb7db1443e884479d2a500770f33817216338715), [`bb7db14`](https://github.com/mastra-ai/mastra/commit/bb7db1443e884479d2a500770f33817216338715), [`bb7db14`](https://github.com/mastra-ai/mastra/commit/bb7db1443e884479d2a500770f33817216338715), [`867df8d`](https://github.com/mastra-ai/mastra/commit/867df8d5994db1d10e65acfcc848d5de0ac9f448), [`e261d3b`](https://github.com/mastra-ai/mastra/commit/e261d3b2f5d3c12d8a47022341f3c0892e3c832e), [`118f940`](https://github.com/mastra-ai/mastra/commit/118f940963a8d17439fe9cdd40b801f27f36eb1e), [`863d020`](https://github.com/mastra-ai/mastra/commit/863d020ab23456d692bb27f219b390a3df05105a), [`2b42f55`](https://github.com/mastra-ai/mastra/commit/2b42f5526da1c7baf8a3f788347d796cee58cc26), [`7028861`](https://github.com/mastra-ai/mastra/commit/7028861e6309c6122e3081cdbf5a3e9e6021a0bc), [`71aa24b`](https://github.com/mastra-ai/mastra/commit/71aa24b60e08550977ad38fad4d0370db2200e96), [`03feec1`](https://github.com/mastra-ai/mastra/commit/03feec19ddfabcbcf44a5863b3b24440dfa9f3d4), [`0258a84`](https://github.com/mastra-ai/mastra/commit/0258a84c9caf11eb5ec484ab66eff546439b3799), [`a4f1cce`](https://github.com/mastra-ai/mastra/commit/a4f1cce6b28af7e524e5c5c7ea244e27ce26d875), [`a50a56d`](https://github.com/mastra-ai/mastra/commit/a50a56d44e8fff48b2f7feb5b1867956f7aee56e), [`1c071cc`](https://github.com/mastra-ai/mastra/commit/1c071ccc8febdcea6437670bb2c840b357ad14a4), [`3d60a7c`](https://github.com/mastra-ai/mastra/commit/3d60a7ceac928e9f871b52e7380cb38d6c887404), [`c384bb7`](https://github.com/mastra-ai/mastra/commit/c384bb7d605e8bad5511e9f7831cc0966c54a92b), [`9ab762d`](https://github.com/mastra-ai/mastra/commit/9ab762da1b497085b17f5b382bc77d114efaf4ac), [`e68f1e4`](https://github.com/mastra-ai/mastra/commit/e68f1e4fded15b0f66038a38e75f2ce81d31993b), [`08ec05d`](https://github.com/mastra-ai/mastra/commit/08ec05d69615a3bc504a67adcdef2c5a7ccc6b70), [`21bf680`](https://github.com/mastra-ai/mastra/commit/21bf68014b233372a04e8e809edd86762e0067ac), [`6badebe`](https://github.com/mastra-ai/mastra/commit/6badebe2089870d28421878680ef5dab34e47b14), [`0f39af2`](https://github.com/mastra-ai/mastra/commit/0f39af2e4640fb86a03e05b9eae733a85d79e127), [`d4fcb2a`](https://github.com/mastra-ai/mastra/commit/d4fcb2a05ed8ee1e186a1ba73c970d58f3a8fbeb), [`181631c`](https://github.com/mastra-ai/mastra/commit/181631cc843c9ce8d6a4d2166bd30fe9fb26f975), [`eb84c03`](https://github.com/mastra-ai/mastra/commit/eb84c033fe240967e4747baa0a3749476b8a154e), [`4316aa7`](https://github.com/mastra-ai/mastra/commit/4316aa751f1d87bf218f0c8dc7ed455218c72d7e), [`c5b8f4d`](https://github.com/mastra-ai/mastra/commit/c5b8f4d960ff8e9eb03cfbac57353b0fc75ba065), [`efa8fcb`](https://github.com/mastra-ai/mastra/commit/efa8fcbb359ef3bafafa56bbc26eb93a09eed2d7), [`0fe13cb`](https://github.com/mastra-ai/mastra/commit/0fe13cb47c615878923a0473bfdbb13a93912f43), [`05df5aa`](https://github.com/mastra-ai/mastra/commit/05df5aaa60a6e0cf342df4e33e93825dd9a8cc5f), [`ce056b1`](https://github.com/mastra-ai/mastra/commit/ce056b15dedff15be6e738b739b4f27634e0e02c), [`f211f27`](https://github.com/mastra-ai/mastra/commit/f211f27d4086ee1f13d3c48ab16534fbff33c872), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`4d7adbb`](https://github.com/mastra-ai/mastra/commit/4d7adbbddb62efd64ac6101a9006cd6b4b11b735), [`134c9e8`](https://github.com/mastra-ai/mastra/commit/134c9e89c81ead194be5ed0e81c4f8c488dc3ce5), [`010b8c3`](https://github.com/mastra-ai/mastra/commit/010b8c33b30b1f47821a3d5a9255b0cf2a097110), [`efa8fcb`](https://github.com/mastra-ai/mastra/commit/efa8fcbb359ef3bafafa56bbc26eb93a09eed2d7), [`79b4bc3`](https://github.com/mastra-ai/mastra/commit/79b4bc3619950443573652ecff8fdbaf8bcd3544), [`9eae6ba`](https://github.com/mastra-ai/mastra/commit/9eae6ba4ab313969aa4e04cafb135e39364c1488), [`1a4b219`](https://github.com/mastra-ai/mastra/commit/1a4b21978086d7f23d445b0826cfe2e53e09ef3d), [`c004905`](https://github.com/mastra-ai/mastra/commit/c0049055e2aaa4e14e49fe6acb620447894ebb6e), [`a5dbc7d`](https://github.com/mastra-ai/mastra/commit/a5dbc7d1068583370aa36dfabdbddf7ef93426de), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`d2266ce`](https://github.com/mastra-ai/mastra/commit/d2266ce004101f748e439123a963d18eaa762000), [`7a1dd9b`](https://github.com/mastra-ai/mastra/commit/7a1dd9b271a5d4bbc6a3aff3670a50d257785c5f), [`e5f8df2`](https://github.com/mastra-ai/mastra/commit/e5f8df2866329ac8a0e9cc09387b8ef42e774c30), [`7c6a095`](https://github.com/mastra-ai/mastra/commit/7c6a095d3f5319525d23f3e68fb94b0970ba9354), [`7c6a095`](https://github.com/mastra-ai/mastra/commit/7c6a095d3f5319525d23f3e68fb94b0970ba9354), [`601701e`](https://github.com/mastra-ai/mastra/commit/601701eacc0971fb51cd6ca5b3b1852c0e32d06e), [`dba543b`](https://github.com/mastra-ai/mastra/commit/dba543b20a9bf8cab4595d7b3a1edbc35d7cdb00), [`59a0546`](https://github.com/mastra-ai/mastra/commit/59a0546f9f0208780808f9af8382623fe4744fc5), [`daa53f8`](https://github.com/mastra-ai/mastra/commit/daa53f83f48a2e6a76961502422bc79c1be63bc5), [`0ab4f50`](https://github.com/mastra-ai/mastra/commit/0ab4f5096a8220158beaf2949786fbece2ea7616), [`8790526`](https://github.com/mastra-ai/mastra/commit/8790526bbe5abb86215f3b10a78072859919ea6b), [`be033b1`](https://github.com/mastra-ai/mastra/commit/be033b155fdd73daef0a7d7745a77443744af699), [`50da844`](https://github.com/mastra-ai/mastra/commit/50da84491b8be7d3d5cb7d0cae88f933155fdd91), [`9df643a`](https://github.com/mastra-ai/mastra/commit/9df643a476c08ce4e635a24570a0d9da164d8824), [`5527b00`](https://github.com/mastra-ai/mastra/commit/5527b005884b20768d8d3e0f9312100dd1cbe807), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`aa2174e`](https://github.com/mastra-ai/mastra/commit/aa2174e7148f7b03777f1e0037488481cac379a8), [`70dd38b`](https://github.com/mastra-ai/mastra/commit/70dd38bdb75a819155a1b4c49ba99612a1a56113), [`56a67b0`](https://github.com/mastra-ai/mastra/commit/56a67b0871e1d5d6af4eb122476343120d22bd48), [`14cb4dd`](https://github.com/mastra-ai/mastra/commit/14cb4dd0e446866501ba0956a4b6b294cf944801), [`24530f7`](https://github.com/mastra-ai/mastra/commit/24530f77f6bacc91ad64409ac4cdd166574c9354), [`8102b70`](https://github.com/mastra-ai/mastra/commit/8102b70ea624ec9bb4abd1263c3b599da6298662), [`558f920`](https://github.com/mastra-ai/mastra/commit/558f9202ec78fa472e40fe59ff18baaa5b3ad05d), [`30f7747`](https://github.com/mastra-ai/mastra/commit/30f774728632ff87f1f8dd68e1a3b5f6171afe1f), [`ca8ed55`](https://github.com/mastra-ai/mastra/commit/ca8ed55d505e93ca6196a149b6073c7836672d17), [`c300b24`](https://github.com/mastra-ai/mastra/commit/c300b249f71c169246f8aca4df09eb347df6a296), [`c00c0f9`](https://github.com/mastra-ai/mastra/commit/c00c0f9b4fcfa5fa3a24c22e59bd4a2e29b000c1), [`93fe791`](https://github.com/mastra-ai/mastra/commit/93fe79182302c8dfaca7606ac279d37960491149), [`5eb5334`](https://github.com/mastra-ai/mastra/commit/5eb5334bfc17f95cb18e99221009595042182aab), [`c384bb7`](https://github.com/mastra-ai/mastra/commit/c384bb7d605e8bad5511e9f7831cc0966c54a92b), [`29ccfe1`](https://github.com/mastra-ai/mastra/commit/29ccfe1355c297cf7c55ee262dfc9d485f70f912), [`ea1d441`](https://github.com/mastra-ai/mastra/commit/ea1d441622cdb25234e842c49c2a658c9f8a5d99), [`118f940`](https://github.com/mastra-ai/mastra/commit/118f940963a8d17439fe9cdd40b801f27f36eb1e), [`ff66176`](https://github.com/mastra-ai/mastra/commit/ff6617605a69816287e399c09a1c5595f7aa7ca9), [`cebd085`](https://github.com/mastra-ai/mastra/commit/cebd0853c05b7c2d450f72660336795d700d3682), [`3779acf`](https://github.com/mastra-ai/mastra/commit/3779acfe44f93696e7365c0951911fd8e7d98ff4), [`73f7a65`](https://github.com/mastra-ai/mastra/commit/73f7a65043848a50298f55a0405648cc8985ac84), [`23d7c9b`](https://github.com/mastra-ai/mastra/commit/23d7c9bea3d38fb48aa1a2046fd241c8031ae94f), [`59e0e72`](https://github.com/mastra-ai/mastra/commit/59e0e72455153fd0ba4665819af37c4453fda81d), [`9c6d7f3`](https://github.com/mastra-ai/mastra/commit/9c6d7f33312ffe8b69a2bd42133a5b23bcb066fa), [`863d020`](https://github.com/mastra-ai/mastra/commit/863d020ab23456d692bb27f219b390a3df05105a), [`9fd6cb2`](https://github.com/mastra-ai/mastra/commit/9fd6cb280edbac7804e203b0bc41c11918e598cd), [`0c8d472`](https://github.com/mastra-ai/mastra/commit/0c8d4725cbf57ee239fa157e448170ad8b470d64), [`b1c9192`](https://github.com/mastra-ai/mastra/commit/b1c9192a46e60607dfdebe3673ef8683ece1a4e7), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`1975c0d`](https://github.com/mastra-ai/mastra/commit/1975c0d721512432a111f285ebbac853ba6faab6), [`b72f7f2`](https://github.com/mastra-ai/mastra/commit/b72f7f2921547ca9f1ba66cb02836c18d7db123e), [`cec8a1e`](https://github.com/mastra-ai/mastra/commit/cec8a1e7ffaefa70862035ef001702634a2f87d3), [`ad04404`](https://github.com/mastra-ai/mastra/commit/ad04404ffd0ba9db63c76177d3ec53fc7d9ab422), [`d2266ce`](https://github.com/mastra-ai/mastra/commit/d2266ce004101f748e439123a963d18eaa762000), [`c23eaca`](https://github.com/mastra-ai/mastra/commit/c23eacacf81370bab96cdc1942a04bdfb54919f2), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`9664d5a`](https://github.com/mastra-ai/mastra/commit/9664d5ae20a0866be381b2fa8577b108ecefc187), [`934f53a`](https://github.com/mastra-ai/mastra/commit/934f53a34b4b1a47ea501381b66862eb1e643b5a), [`6dac62a`](https://github.com/mastra-ai/mastra/commit/6dac62a9c74245674ae3f3e83e879ea802fb69ad), [`fe42ae2`](https://github.com/mastra-ai/mastra/commit/fe42ae285d037a9e41e5744a78fc823121ba1e7e), [`326e7f2`](https://github.com/mastra-ai/mastra/commit/326e7f2a251be730e1de67def2ee07519b8cd6c4), [`d2266ce`](https://github.com/mastra-ai/mastra/commit/d2266ce004101f748e439123a963d18eaa762000), [`adf34eb`](https://github.com/mastra-ai/mastra/commit/adf34eb2a1eb13eace24db7ebcd70e1dc820c978), [`1675a24`](https://github.com/mastra-ai/mastra/commit/1675a240d52f3e522d10fef40cb4d65f88fc6a30), [`d26d0ef`](https://github.com/mastra-ai/mastra/commit/d26d0efa440007b89516fe17d716cd2ddeb654b8), [`753fa72`](https://github.com/mastra-ai/mastra/commit/753fa728a7ae8fe2f066d87bd57eb37a6e942862), [`3e3ea86`](https://github.com/mastra-ai/mastra/commit/3e3ea86f2da9e962fcd3f667d74d74b6043514ad), [`84002dc`](https://github.com/mastra-ai/mastra/commit/84002dc33039206e128123570cfe4d059634af60), [`3401756`](https://github.com/mastra-ai/mastra/commit/34017564f9336c89c490d764220686a407c90c98), [`c1e3d38`](https://github.com/mastra-ai/mastra/commit/c1e3d3865d59b8204998e94cc0e01c6280320c2c), [`c403457`](https://github.com/mastra-ai/mastra/commit/c403457f6bc2011145da4b6b5f7f3a58aea5094d), [`d2266ce`](https://github.com/mastra-ai/mastra/commit/d2266ce004101f748e439123a963d18eaa762000), [`71aa24b`](https://github.com/mastra-ai/mastra/commit/71aa24b60e08550977ad38fad4d0370db2200e96), [`1b6cad1`](https://github.com/mastra-ai/mastra/commit/1b6cad1368e932140c78f077aed70702340952c7), [`ce0c31d`](https://github.com/mastra-ai/mastra/commit/ce0c31df709cf786f5889bd22a5d5863240858c9), [`24f761d`](https://github.com/mastra-ai/mastra/commit/24f761d318be3bf4667a5d28361aa3a38a60ae90), [`c7ed506`](https://github.com/mastra-ai/mastra/commit/c7ed50626e261d542fb0b75a3d4cce03c46f5fbf), [`12a2c1a`](https://github.com/mastra-ai/mastra/commit/12a2c1ae2ff6d59b1fffae9127f98a5c9d497099), [`258b605`](https://github.com/mastra-ai/mastra/commit/258b60500f72e7b2b85ccf075627ae61d04185ff), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`2bd4222`](https://github.com/mastra-ai/mastra/commit/2bd4222279081408137efb219c5495934ab1aad6), [`802da3f`](https://github.com/mastra-ai/mastra/commit/802da3f09cb874bd80a139b92de2092977f6cf05), [`ac20ee0`](https://github.com/mastra-ai/mastra/commit/ac20ee0829ec76c193d2d1964a543f29f26ca5b4), [`26295ef`](https://github.com/mastra-ai/mastra/commit/26295ef1bcf50053c99e6d99bae27aadbc099d62), [`436ce1f`](https://github.com/mastra-ai/mastra/commit/436ce1fab4f03bdec6884ac8b46d3219ac84a1f0), [`720f226`](https://github.com/mastra-ai/mastra/commit/720f2266a6a15a18896bd17d44e4591cb4e334f8), [`ba78ea8`](https://github.com/mastra-ai/mastra/commit/ba78ea82c16cd055c29e11098db9edef2d0fe43b), [`522f735`](https://github.com/mastra-ai/mastra/commit/522f735b22c22fea91f7ad69810e5ced4c84d6be), [`12a2c1a`](https://github.com/mastra-ai/mastra/commit/12a2c1ae2ff6d59b1fffae9127f98a5c9d497099), [`12a2c1a`](https://github.com/mastra-ai/mastra/commit/12a2c1ae2ff6d59b1fffae9127f98a5c9d497099), [`195eb99`](https://github.com/mastra-ai/mastra/commit/195eb99712c03b57a315024dc7fc9f3f993e7273), [`010b8c3`](https://github.com/mastra-ai/mastra/commit/010b8c33b30b1f47821a3d5a9255b0cf2a097110), [`95deece`](https://github.com/mastra-ai/mastra/commit/95deece3b282a96184786bf29f89129b0fc146a2), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`c326605`](https://github.com/mastra-ai/mastra/commit/c326605e05b85b6a258b35fe70d34439b8fe885a), [`c384bb7`](https://github.com/mastra-ai/mastra/commit/c384bb7d605e8bad5511e9f7831cc0966c54a92b), [`3c71fbe`](https://github.com/mastra-ai/mastra/commit/3c71fbeaab11f1575e6ff67f00ec4a7db31bcc2a), [`6badebe`](https://github.com/mastra-ai/mastra/commit/6badebe2089870d28421878680ef5dab34e47b14), [`5414420`](https://github.com/mastra-ai/mastra/commit/5414420b0c735fd82f419feb084e5a5a07356612), [`8e5d9b8`](https://github.com/mastra-ai/mastra/commit/8e5d9b89d55b2b90d6e4d1a402b5c2ef0b64d34f), [`c840241`](https://github.com/mastra-ai/mastra/commit/c840241cfe79218a2b05e3c709e1694907b3124d)]:
  - @mastra/core@1.90.0
  - @mastra/libsql@1.35.0
  - @mastra/pg@1.41.0
  - @mastra/agent-browser@0.8.1
  - @mastra/connect@1.7.0
  - @mastra/client-js@1.66.0
  - @mastra/redis@1.5.0
  - @mastra/platform-workspace@2.1.0

## 0.5.0-alpha.17

### Patch Changes

- Updated dependencies [[`e42ab85`](https://github.com/mastra-ai/mastra/commit/e42ab856680c48065b0780ed3ea33b07e529aefc), [`7a1dd9b`](https://github.com/mastra-ai/mastra/commit/7a1dd9b271a5d4bbc6a3aff3670a50d257785c5f), [`59a0546`](https://github.com/mastra-ai/mastra/commit/59a0546f9f0208780808f9af8382623fe4744fc5), [`934f53a`](https://github.com/mastra-ai/mastra/commit/934f53a34b4b1a47ea501381b66862eb1e643b5a), [`ce0c31d`](https://github.com/mastra-ai/mastra/commit/ce0c31df709cf786f5889bd22a5d5863240858c9)]:
  - @mastra/core@1.90.0-alpha.16
  - @mastra/libsql@1.35.0-alpha.8
  - @mastra/pg@1.41.0-alpha.9
  - @mastra/client-js@1.66.0-alpha.16

## 0.5.0-alpha.16

### Patch Changes

- Updated dependencies [[`68b1895`](https://github.com/mastra-ai/mastra/commit/68b1895dced54146194e29ff1ea7b88f916eebc0), [`a4f1cce`](https://github.com/mastra-ai/mastra/commit/a4f1cce6b28af7e524e5c5c7ea244e27ce26d875), [`9df643a`](https://github.com/mastra-ai/mastra/commit/9df643a476c08ce4e635a24570a0d9da164d8824), [`5527b00`](https://github.com/mastra-ai/mastra/commit/5527b005884b20768d8d3e0f9312100dd1cbe807)]:
  - @mastra/core@1.90.0-alpha.15
  - @mastra/client-js@1.66.0-alpha.15

## 0.5.0-alpha.15

### Patch Changes

- Fixed a bug that hid suspended tools and pending approvals when users reopened a thread saved by `PlatformMemory`. ([#33678](https://github.com/mastra-ai/mastra/pull/33678))

- Added experimental atomic Knowledge index records to storage contract 5. Schema 4 stays compatible. MongoDB requires transactions. Hosted clients cannot edit index records. ([#33624](https://github.com/mastra-ai/mastra/pull/33624))

- Fixed `knowledge_page` writes through `PlatformKnowledge` failing with "does not expose getPage" when a page linked to something that doesn't exist yet, had a key, or was created at a nested path. A link to a keyed page that is written before that page exists now resolves once the page is created. Fixes [#33654](https://github.com/mastra-ai/mastra/issues/33654). ([#33687](https://github.com/mastra-ai/mastra/pull/33687))

- Updated dependencies [[`cd2103f`](https://github.com/mastra-ai/mastra/commit/cd2103ffa901daaff27a278872a17e694f82ceae), [`5f72847`](https://github.com/mastra-ai/mastra/commit/5f72847d779f9cf1a0ea7d59c050e82be0d1c6fd), [`64845ee`](https://github.com/mastra-ai/mastra/commit/64845eec2c7030f555f538a255acdf33d1249351), [`622792b`](https://github.com/mastra-ai/mastra/commit/622792bb815cd5a1cae17e5138f6713f3e61802d), [`867df8d`](https://github.com/mastra-ai/mastra/commit/867df8d5994db1d10e65acfcc848d5de0ac9f448), [`0fe13cb`](https://github.com/mastra-ai/mastra/commit/0fe13cb47c615878923a0473bfdbb13a93912f43), [`ce056b1`](https://github.com/mastra-ai/mastra/commit/ce056b15dedff15be6e738b739b4f27634e0e02c), [`4d7adbb`](https://github.com/mastra-ai/mastra/commit/4d7adbbddb62efd64ac6101a9006cd6b4b11b735), [`010b8c3`](https://github.com/mastra-ai/mastra/commit/010b8c33b30b1f47821a3d5a9255b0cf2a097110), [`d2266ce`](https://github.com/mastra-ai/mastra/commit/d2266ce004101f748e439123a963d18eaa762000), [`dba543b`](https://github.com/mastra-ai/mastra/commit/dba543b20a9bf8cab4595d7b3a1edbc35d7cdb00), [`93fe791`](https://github.com/mastra-ai/mastra/commit/93fe79182302c8dfaca7606ac279d37960491149), [`1975c0d`](https://github.com/mastra-ai/mastra/commit/1975c0d721512432a111f285ebbac853ba6faab6), [`d2266ce`](https://github.com/mastra-ai/mastra/commit/d2266ce004101f748e439123a963d18eaa762000), [`d2266ce`](https://github.com/mastra-ai/mastra/commit/d2266ce004101f748e439123a963d18eaa762000), [`d2266ce`](https://github.com/mastra-ai/mastra/commit/d2266ce004101f748e439123a963d18eaa762000), [`258b605`](https://github.com/mastra-ai/mastra/commit/258b60500f72e7b2b85ccf075627ae61d04185ff), [`010b8c3`](https://github.com/mastra-ai/mastra/commit/010b8c33b30b1f47821a3d5a9255b0cf2a097110)]:
  - @mastra/core@1.90.0-alpha.14
  - @mastra/connect@1.7.0-alpha.5
  - @mastra/pg@1.41.0-alpha.8
  - @mastra/client-js@1.66.0-alpha.14
  - @mastra/libsql@1.35.0-alpha.7

## 0.5.0-alpha.14

### Patch Changes

- Enable Knowledge activity date ranges and oldest-first pagination on compatible hosted services. Refuse unsupported ranges instead of returning unfiltered activity. ([#33546](https://github.com/mastra-ai/mastra/pull/33546))

- Allow hosted Knowledge scopes with parent-dependent access rules to check placement atomically. Guarded placement stays unavailable until the service supports the parent check. ([#33542](https://github.com/mastra-ai/mastra/pull/33542))

- PlatformKnowledge now reads item links and the instance's property schemas from the hosted Knowledge service. Pages show the sequence items that link to them, and agents resolve property schemas from the instance config, not only the ones importers saved. Against a service that doesn't have these operations yet, item links read as none and schemas come from importers, as before. ([#33537](https://github.com/mastra-ai/mastra/pull/33537))

- `PlatformKnowledge` can delete Knowledge scopes. Each deletion chunk goes to the Knowledge service as one operation, which runs it in its own transaction. A service that doesn't serve it reports scope deletion as unsupported, and an over-limit scope fails with `KnowledgeScopeDeleteTooLargeError`. ([#33562](https://github.com/mastra-ai/mastra/pull/33562))

- `PlatformKnowledge` now supports Knowledge sequences. Agents connected through it can create sequence pages and append, edit, remove and read sequence items. Sequence reads go to the Knowledge service. Sequence page creation and item writes go as one service operation each, and the service runs them in its own transaction. Raw sequence writes and locks are never sent. Against a service that doesn't offer sequence operations yet, reads list no items as before, and writes are refused as unsupported. ([#33537](https://github.com/mastra-ai/mastra/pull/33537))

- Updated dependencies [[`78e6ad5`](https://github.com/mastra-ai/mastra/commit/78e6ad57ad9baebb571a4c12467b4e19e79e0364), [`f4d8afc`](https://github.com/mastra-ai/mastra/commit/f4d8afc5dd9693dd0bd220fc7b660693187fced3), [`ea1d441`](https://github.com/mastra-ai/mastra/commit/ea1d441622cdb25234e842c49c2a658c9f8a5d99), [`bd4396f`](https://github.com/mastra-ai/mastra/commit/bd4396f60bf3d7f7cbef7756ad0df406f762cc8f), [`7028861`](https://github.com/mastra-ai/mastra/commit/7028861e6309c6122e3081cdbf5a3e9e6021a0bc), [`79b4bc3`](https://github.com/mastra-ai/mastra/commit/79b4bc3619950443573652ecff8fdbaf8bcd3544), [`9eae6ba`](https://github.com/mastra-ai/mastra/commit/9eae6ba4ab313969aa4e04cafb135e39364c1488), [`daa53f8`](https://github.com/mastra-ai/mastra/commit/daa53f83f48a2e6a76961502422bc79c1be63bc5), [`ea1d441`](https://github.com/mastra-ai/mastra/commit/ea1d441622cdb25234e842c49c2a658c9f8a5d99), [`c403457`](https://github.com/mastra-ai/mastra/commit/c403457f6bc2011145da4b6b5f7f3a58aea5094d), [`3c71fbe`](https://github.com/mastra-ai/mastra/commit/3c71fbeaab11f1575e6ff67f00ec4a7db31bcc2a)]:
  - @mastra/core@1.90.0-alpha.13
  - @mastra/client-js@1.66.0-alpha.13
  - @mastra/platform-workspace@2.1.0-alpha.4

## 0.5.0-alpha.13

### Patch Changes

- Updated dependencies [[`3e275c2`](https://github.com/mastra-ai/mastra/commit/3e275c22ef94c6fc5e2ec13c6bc6310dea7c98c9), [`5af1621`](https://github.com/mastra-ai/mastra/commit/5af1621eb0d99f8f026e6a0c197206feff9425c9), [`2c25762`](https://github.com/mastra-ai/mastra/commit/2c25762d15fb7e8ccdccc6a97a1837d0f56283f1), [`f09c626`](https://github.com/mastra-ai/mastra/commit/f09c626c5bf7c3441c799ff80cb0822de2da70b4), [`0f39af2`](https://github.com/mastra-ai/mastra/commit/0f39af2e4640fb86a03e05b9eae733a85d79e127), [`aa2174e`](https://github.com/mastra-ai/mastra/commit/aa2174e7148f7b03777f1e0037488481cac379a8), [`56a67b0`](https://github.com/mastra-ai/mastra/commit/56a67b0871e1d5d6af4eb122476343120d22bd48), [`8102b70`](https://github.com/mastra-ai/mastra/commit/8102b70ea624ec9bb4abd1263c3b599da6298662), [`30f7747`](https://github.com/mastra-ai/mastra/commit/30f774728632ff87f1f8dd68e1a3b5f6171afe1f), [`0c8d472`](https://github.com/mastra-ai/mastra/commit/0c8d4725cbf57ee239fa157e448170ad8b470d64), [`12a2c1a`](https://github.com/mastra-ai/mastra/commit/12a2c1ae2ff6d59b1fffae9127f98a5c9d497099), [`802da3f`](https://github.com/mastra-ai/mastra/commit/802da3f09cb874bd80a139b92de2092977f6cf05), [`12a2c1a`](https://github.com/mastra-ai/mastra/commit/12a2c1ae2ff6d59b1fffae9127f98a5c9d497099), [`12a2c1a`](https://github.com/mastra-ai/mastra/commit/12a2c1ae2ff6d59b1fffae9127f98a5c9d497099), [`95deece`](https://github.com/mastra-ai/mastra/commit/95deece3b282a96184786bf29f89129b0fc146a2), [`c326605`](https://github.com/mastra-ai/mastra/commit/c326605e05b85b6a258b35fe70d34439b8fe885a)]:
  - @mastra/agent-browser@0.8.1-alpha.0
  - @mastra/core@1.90.0-alpha.12
  - @mastra/client-js@1.66.0-alpha.12
  - @mastra/redis@1.5.0-alpha.1
  - @mastra/libsql@1.35.0-alpha.6
  - @mastra/pg@1.41.0-alpha.7
  - @mastra/connect@1.7.0-alpha.4

## 0.5.0-alpha.12

### Patch Changes

- Updated dependencies [[`21bf680`](https://github.com/mastra-ai/mastra/commit/21bf68014b233372a04e8e809edd86762e0067ac), [`26295ef`](https://github.com/mastra-ai/mastra/commit/26295ef1bcf50053c99e6d99bae27aadbc099d62)]:
  - @mastra/core@1.90.0-alpha.11
  - @mastra/client-js@1.66.0-alpha.11

## 0.5.0-alpha.11

### Patch Changes

- Updated dependencies [[`efa8fcb`](https://github.com/mastra-ai/mastra/commit/efa8fcbb359ef3bafafa56bbc26eb93a09eed2d7), [`efa8fcb`](https://github.com/mastra-ai/mastra/commit/efa8fcbb359ef3bafafa56bbc26eb93a09eed2d7)]:
  - @mastra/core@1.90.0-alpha.10
  - @mastra/client-js@1.66.0-alpha.10

## 0.5.0-alpha.10

### Patch Changes

- Updated dependencies [[`8995f47`](https://github.com/mastra-ai/mastra/commit/8995f4738eb62f5162e4ae5d3fe60c1aa44a8667), [`7790e0d`](https://github.com/mastra-ai/mastra/commit/7790e0dc9d5d7cf5a01f7274a8bfb199e1242487), [`8e97bc9`](https://github.com/mastra-ai/mastra/commit/8e97bc9e21658c9cbb997aeb147585786156debb), [`460082d`](https://github.com/mastra-ai/mastra/commit/460082dfc918ab9c1070e92e51c8e7e6e5b42c92), [`03ce4e0`](https://github.com/mastra-ai/mastra/commit/03ce4e0d9799dbac6780067312cefdb615556bea), [`57dd621`](https://github.com/mastra-ai/mastra/commit/57dd621ec829848148b1d405535a115f757b4332), [`e55902d`](https://github.com/mastra-ai/mastra/commit/e55902d4f350d289430176940ba767f488c796d7), [`2b42f55`](https://github.com/mastra-ai/mastra/commit/2b42f5526da1c7baf8a3f788347d796cee58cc26), [`1c071cc`](https://github.com/mastra-ai/mastra/commit/1c071ccc8febdcea6437670bb2c840b357ad14a4), [`c5b8f4d`](https://github.com/mastra-ai/mastra/commit/c5b8f4d960ff8e9eb03cfbac57353b0fc75ba065), [`c00c0f9`](https://github.com/mastra-ai/mastra/commit/c00c0f9b4fcfa5fa3a24c22e59bd4a2e29b000c1), [`b72f7f2`](https://github.com/mastra-ai/mastra/commit/b72f7f2921547ca9f1ba66cb02836c18d7db123e), [`c23eaca`](https://github.com/mastra-ai/mastra/commit/c23eacacf81370bab96cdc1942a04bdfb54919f2), [`3e3ea86`](https://github.com/mastra-ai/mastra/commit/3e3ea86f2da9e962fcd3f667d74d74b6043514ad), [`84002dc`](https://github.com/mastra-ai/mastra/commit/84002dc33039206e128123570cfe4d059634af60)]:
  - @mastra/core@1.90.0-alpha.9
  - @mastra/pg@1.41.0-alpha.6
  - @mastra/client-js@1.66.0-alpha.9
  - @mastra/libsql@1.35.0-alpha.5

## 0.5.0-alpha.9

### Minor Changes

- Added `project.getDatasetsStorage()` and `project.getExperimentsStorage()`, storage domains that store your own Mastra app's datasets and experiments in a Mastra platform project. Add both to a composite store, and your app's datasets manager, `startExperiment`, and Studio work as with a local store, while the rows live in the project where your team sees them. ([#33314](https://github.com/mastra-ai/mastra/pull/33314))

  ```ts
  import { MastraProject } from '@mastra/platform';

  const project = new MastraProject();

  export const mastra = new Mastra({
    storage: new MastraCompositeStore({
      id: 'storage',
      default: new LibSQLStore({ id: 'local', url: 'file:./mastra.db' }),
      domains: { datasets: project.getDatasetsStorage(), experiments: project.getExperimentsStorage() },
    }),
  });
  ```

  Platform failures throw `PlatformDatasetsStorageError` with the failed call, status, and whether repeating it is safe. Calls are retried only when that can't duplicate a write. Large imports are sent in chunks of up to 500 items, and a failure partway through throws `PlatformDatasetsStorageBatchError` with how many items were saved.

### Patch Changes

- Updated dependencies [[`3e8793c`](https://github.com/mastra-ai/mastra/commit/3e8793c95ea4c9a4938732bde9247ff98cf5fddd), [`c004905`](https://github.com/mastra-ai/mastra/commit/c0049055e2aaa4e14e49fe6acb620447894ebb6e), [`754a8b2`](https://github.com/mastra-ai/mastra/commit/754a8b209369805b488373fac5124fad7a4e1d2c), [`134c9e8`](https://github.com/mastra-ai/mastra/commit/134c9e89c81ead194be5ed0e81c4f8c488dc3ce5), [`c004905`](https://github.com/mastra-ai/mastra/commit/c0049055e2aaa4e14e49fe6acb620447894ebb6e), [`a5dbc7d`](https://github.com/mastra-ai/mastra/commit/a5dbc7d1068583370aa36dfabdbddf7ef93426de), [`e5f8df2`](https://github.com/mastra-ai/mastra/commit/e5f8df2866329ac8a0e9cc09387b8ef42e774c30), [`be033b1`](https://github.com/mastra-ai/mastra/commit/be033b155fdd73daef0a7d7745a77443744af699), [`ff66176`](https://github.com/mastra-ai/mastra/commit/ff6617605a69816287e399c09a1c5595f7aa7ca9), [`9c6d7f3`](https://github.com/mastra-ai/mastra/commit/9c6d7f33312ffe8b69a2bd42133a5b23bcb066fa), [`fe42ae2`](https://github.com/mastra-ai/mastra/commit/fe42ae285d037a9e41e5744a78fc823121ba1e7e), [`522f735`](https://github.com/mastra-ai/mastra/commit/522f735b22c22fea91f7ad69810e5ced4c84d6be)]:
  - @mastra/core@1.90.0-alpha.8
  - @mastra/libsql@1.35.0-alpha.5
  - @mastra/platform-workspace@2.1.0-alpha.3
  - @mastra/client-js@1.66.0-alpha.8

## 0.5.0-alpha.8

### Patch Changes

- Updated dependencies [[`7f57c26`](https://github.com/mastra-ai/mastra/commit/7f57c2671c02f5055f562cea8d332bd88d01ef3d), [`2167f81`](https://github.com/mastra-ai/mastra/commit/2167f813bb648336efb57ebc4ddffa81df061631), [`7da21fc`](https://github.com/mastra-ai/mastra/commit/7da21fc083f8be6472816e3caab3c73a9f192bd2), [`d6483bc`](https://github.com/mastra-ai/mastra/commit/d6483bc2c32112007fb3e6f5a84ac82fdee57220), [`b2f4b89`](https://github.com/mastra-ai/mastra/commit/b2f4b89f356cc08b43293a7f3a7d81e75356b4b2), [`e261d3b`](https://github.com/mastra-ai/mastra/commit/e261d3b2f5d3c12d8a47022341f3c0892e3c832e), [`08ec05d`](https://github.com/mastra-ai/mastra/commit/08ec05d69615a3bc504a67adcdef2c5a7ccc6b70), [`d4fcb2a`](https://github.com/mastra-ai/mastra/commit/d4fcb2a05ed8ee1e186a1ba73c970d58f3a8fbeb), [`eb84c03`](https://github.com/mastra-ai/mastra/commit/eb84c033fe240967e4747baa0a3749476b8a154e), [`5eb5334`](https://github.com/mastra-ai/mastra/commit/5eb5334bfc17f95cb18e99221009595042182aab), [`23d7c9b`](https://github.com/mastra-ai/mastra/commit/23d7c9bea3d38fb48aa1a2046fd241c8031ae94f), [`b1c9192`](https://github.com/mastra-ai/mastra/commit/b1c9192a46e60607dfdebe3673ef8683ece1a4e7), [`6dac62a`](https://github.com/mastra-ai/mastra/commit/6dac62a9c74245674ae3f3e83e879ea802fb69ad), [`1675a24`](https://github.com/mastra-ai/mastra/commit/1675a240d52f3e522d10fef40cb4d65f88fc6a30), [`5414420`](https://github.com/mastra-ai/mastra/commit/5414420b0c735fd82f419feb084e5a5a07356612)]:
  - @mastra/core@1.90.0-alpha.7
  - @mastra/client-js@1.66.0-alpha.7
  - @mastra/connect@1.7.0-alpha.3

## 0.5.0-alpha.7

### Patch Changes

- Updated dependencies [[`b5f7067`](https://github.com/mastra-ai/mastra/commit/b5f7067cba0e200366ed2b7cfaf6e85c65ac9d85), [`07f43bd`](https://github.com/mastra-ai/mastra/commit/07f43bd7e84e57101d84143b5cdbefef8a87dedf), [`70dd38b`](https://github.com/mastra-ai/mastra/commit/70dd38bdb75a819155a1b4c49ba99612a1a56113), [`24530f7`](https://github.com/mastra-ai/mastra/commit/24530f77f6bacc91ad64409ac4cdd166574c9354), [`c1e3d38`](https://github.com/mastra-ai/mastra/commit/c1e3d3865d59b8204998e94cc0e01c6280320c2c)]:
  - @mastra/client-js@1.66.0-alpha.6
  - @mastra/core@1.90.0-alpha.6
  - @mastra/connect@1.7.0-alpha.2

## 0.5.0-alpha.6

### Minor Changes

- Share browser login, token verification and exchange, and organization listing through `@mastra/platform/auth`. Hosts own credential storage. The CLI continues using `~/.mastra/credentials.json`. ([#33187](https://github.com/mastra-ai/mastra/pull/33187))

  ```ts
  import { startBrowserLogin, listOrganizations } from '@mastra/platform/auth';

  const login = await startBrowserLogin({ openBrowser: false });
  console.log('Sign in at', login.url);
  const { token } = await login.credentials;
  const organizations = await listOrganizations(token);
  ```

## 0.5.0-alpha.5

### Patch Changes

- Updated dependencies [[`5a0a37e`](https://github.com/mastra-ai/mastra/commit/5a0a37e92473ebfe2b1b8cd3cf3947f17a21b4fd), [`7c6a095`](https://github.com/mastra-ai/mastra/commit/7c6a095d3f5319525d23f3e68fb94b0970ba9354), [`71aa24b`](https://github.com/mastra-ai/mastra/commit/71aa24b60e08550977ad38fad4d0370db2200e96), [`71aa24b`](https://github.com/mastra-ai/mastra/commit/71aa24b60e08550977ad38fad4d0370db2200e96), [`c384bb7`](https://github.com/mastra-ai/mastra/commit/c384bb7d605e8bad5511e9f7831cc0966c54a92b), [`7c6a095`](https://github.com/mastra-ai/mastra/commit/7c6a095d3f5319525d23f3e68fb94b0970ba9354), [`7c6a095`](https://github.com/mastra-ai/mastra/commit/7c6a095d3f5319525d23f3e68fb94b0970ba9354), [`c384bb7`](https://github.com/mastra-ai/mastra/commit/c384bb7d605e8bad5511e9f7831cc0966c54a92b), [`29ccfe1`](https://github.com/mastra-ai/mastra/commit/29ccfe1355c297cf7c55ee262dfc9d485f70f912), [`59e0e72`](https://github.com/mastra-ai/mastra/commit/59e0e72455153fd0ba4665819af37c4453fda81d), [`ad04404`](https://github.com/mastra-ai/mastra/commit/ad04404ffd0ba9db63c76177d3ec53fc7d9ab422), [`71aa24b`](https://github.com/mastra-ai/mastra/commit/71aa24b60e08550977ad38fad4d0370db2200e96), [`c384bb7`](https://github.com/mastra-ai/mastra/commit/c384bb7d605e8bad5511e9f7831cc0966c54a92b)]:
  - @mastra/core@1.90.0-alpha.5
  - @mastra/client-js@1.66.0-alpha.5
  - @mastra/pg@1.41.0-alpha.5
  - @mastra/libsql@1.35.0-alpha.4
  - @mastra/connect@1.7.0-alpha.1

## 0.5.0-alpha.4

### Patch Changes

- Updated dependencies [[`ed82ff6`](https://github.com/mastra-ai/mastra/commit/ed82ff6b703fca0e1c043c9afdfe96b2cde9ee9d), [`bb64b73`](https://github.com/mastra-ai/mastra/commit/bb64b730a846e9dca806db5dd68b678f6be33855), [`8f200bc`](https://github.com/mastra-ai/mastra/commit/8f200bc7fdd3eac3f3097f496654b52fac2c6536), [`118f940`](https://github.com/mastra-ai/mastra/commit/118f940963a8d17439fe9cdd40b801f27f36eb1e), [`03feec1`](https://github.com/mastra-ai/mastra/commit/03feec19ddfabcbcf44a5863b3b24440dfa9f3d4), [`9ab762d`](https://github.com/mastra-ai/mastra/commit/9ab762da1b497085b17f5b382bc77d114efaf4ac), [`f211f27`](https://github.com/mastra-ai/mastra/commit/f211f27d4086ee1f13d3c48ab16534fbff33c872), [`558f920`](https://github.com/mastra-ai/mastra/commit/558f9202ec78fa472e40fe59ff18baaa5b3ad05d), [`118f940`](https://github.com/mastra-ai/mastra/commit/118f940963a8d17439fe9cdd40b801f27f36eb1e), [`3401756`](https://github.com/mastra-ai/mastra/commit/34017564f9336c89c490d764220686a407c90c98)]:
  - @mastra/connect@1.7.0-alpha.0
  - @mastra/core@1.90.0-alpha.4
  - @mastra/libsql@1.35.0-alpha.3
  - @mastra/pg@1.41.0-alpha.4
  - @mastra/platform-workspace@2.1.0-alpha.2
  - @mastra/client-js@1.66.0-alpha.4

## 0.5.0-alpha.3

### Minor Changes

- Added `scoreFailures` to the result of `PlatformDataset.submitExperimentResult()`. When the Platform saves the result but can't confirm its scores were stored (for example, the organization is paused on quota), the call now resolves with the row currently stored for that item and attempt and lists every scorer submitted in that call in `scoreFailures`. If another submission for the same item and attempt replaced the row in the meantime, the returned row is that submission's. Before, it threw an error even though the result was saved. Some of those scores may have been stored. Resubmitting the result sends the same score IDs. ([#33068](https://github.com/mastra-ai/mastra/pull/33068))

  **Before**

  ```ts
  try {
    await dataset.submitExperimentResult({ experimentId, itemId, output, scores, completedAt: new Date() });
  } catch (error) {
    // MastraPlatformError with status 502, although the result was saved
  }
  ```

  **After**

  ```ts
  const { scoreFailures } = await dataset.submitExperimentResult({
    experimentId,
    itemId,
    output,
    scores,
    completedAt: new Date(),
  });
  if (scoreFailures.length > 0) {
    // Resubmit to retry the scores, or report them
  }
  ```

### Patch Changes

- Updated dependencies [[`8383fd6`](https://github.com/mastra-ai/mastra/commit/8383fd648df0dfa9c7eca139dd62e205d0264afd), [`da96085`](https://github.com/mastra-ai/mastra/commit/da9608579e537bf6f72d33d159d8ba03e0a50159), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`3d60a7c`](https://github.com/mastra-ai/mastra/commit/3d60a7ceac928e9f871b52e7380cb38d6c887404), [`3d60a7c`](https://github.com/mastra-ai/mastra/commit/3d60a7ceac928e9f871b52e7380cb38d6c887404), [`6badebe`](https://github.com/mastra-ai/mastra/commit/6badebe2089870d28421878680ef5dab34e47b14), [`05df5aa`](https://github.com/mastra-ai/mastra/commit/05df5aaa60a6e0cf342df4e33e93825dd9a8cc5f), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`1a4b219`](https://github.com/mastra-ai/mastra/commit/1a4b21978086d7f23d445b0826cfe2e53e09ef3d), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`601701e`](https://github.com/mastra-ai/mastra/commit/601701eacc0971fb51cd6ca5b3b1852c0e32d06e), [`50da844`](https://github.com/mastra-ai/mastra/commit/50da84491b8be7d3d5cb7d0cae88f933155fdd91), [`14cb4dd`](https://github.com/mastra-ai/mastra/commit/14cb4dd0e446866501ba0956a4b6b294cf944801), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`9664d5a`](https://github.com/mastra-ai/mastra/commit/9664d5ae20a0866be381b2fa8577b108ecefc187), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`ac20ee0`](https://github.com/mastra-ai/mastra/commit/ac20ee0829ec76c193d2d1964a543f29f26ca5b4), [`6badebe`](https://github.com/mastra-ai/mastra/commit/6badebe2089870d28421878680ef5dab34e47b14), [`8e5d9b8`](https://github.com/mastra-ai/mastra/commit/8e5d9b89d55b2b90d6e4d1a402b5c2ef0b64d34f), [`c840241`](https://github.com/mastra-ai/mastra/commit/c840241cfe79218a2b05e3c709e1694907b3124d)]:
  - @mastra/core@1.90.0-alpha.3
  - @mastra/libsql@1.35.0-alpha.2
  - @mastra/client-js@1.66.0-alpha.3
  - @mastra/pg@1.41.0-alpha.3

## 0.4.2-alpha.2

### Patch Changes

- Updated dependencies [[`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`181631c`](https://github.com/mastra-ai/mastra/commit/181631cc843c9ce8d6a4d2166bd30fe9fb26f975), [`0ab4f50`](https://github.com/mastra-ai/mastra/commit/0ab4f5096a8220158beaf2949786fbece2ea7616), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`3779acf`](https://github.com/mastra-ai/mastra/commit/3779acfe44f93696e7365c0951911fd8e7d98ff4), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`adf34eb`](https://github.com/mastra-ai/mastra/commit/adf34eb2a1eb13eace24db7ebcd70e1dc820c978), [`24f761d`](https://github.com/mastra-ai/mastra/commit/24f761d318be3bf4667a5d28361aa3a38a60ae90), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69)]:
  - @mastra/libsql@1.35.0-alpha.1
  - @mastra/pg@1.41.0-alpha.2
  - @mastra/core@1.90.0-alpha.2
  - @mastra/platform-workspace@2.1.0-alpha.1
  - @mastra/client-js@1.65.1-alpha.2

## 0.4.2-alpha.1

### Patch Changes

- Updated dependencies [[`a50a56d`](https://github.com/mastra-ai/mastra/commit/a50a56d44e8fff48b2f7feb5b1867956f7aee56e), [`4316aa7`](https://github.com/mastra-ai/mastra/commit/4316aa751f1d87bf218f0c8dc7ed455218c72d7e), [`c300b24`](https://github.com/mastra-ai/mastra/commit/c300b249f71c169246f8aca4df09eb347df6a296), [`ba78ea8`](https://github.com/mastra-ai/mastra/commit/ba78ea82c16cd055c29e11098db9edef2d0fe43b)]:
  - @mastra/core@1.90.0-alpha.1
  - @mastra/pg@1.40.2-alpha.1
  - @mastra/client-js@1.65.1-alpha.1
  - @mastra/libsql@1.34.1-alpha.0

## 0.4.2-alpha.0

### Patch Changes

- Browser recording types now include `hls`, so `browsers.capabilities()` and `browsers.recordings()` results can report HLS recordings in `recording.formats` and `format`. ([#32887](https://github.com/mastra-ai/mastra/pull/32887))

  If your code handles every recording format exhaustively, add an `hls` case:

  ```ts
  const labels: Record<PlatformBrowserRecording['format'], string> = {
    mp4: 'Video',
    rrweb: 'Session replay',
    hls: 'HLS stream',
  };
  ```

- Updated dependencies [[`7e2ff1e`](https://github.com/mastra-ai/mastra/commit/7e2ff1e17b83d7cd5370c82db711d6a82dc13fb3), [`7e2ff1e`](https://github.com/mastra-ai/mastra/commit/7e2ff1e17b83d7cd5370c82db711d6a82dc13fb3), [`284926d`](https://github.com/mastra-ai/mastra/commit/284926d9dc600f0fffbf0f2f419fa9f6822c1911), [`73f7a65`](https://github.com/mastra-ai/mastra/commit/73f7a65043848a50298f55a0405648cc8985ac84), [`a1ccd37`](https://github.com/mastra-ai/mastra/commit/a1ccd37e39b94337e8b879fa476b2e2444d284ea), [`cebd085`](https://github.com/mastra-ai/mastra/commit/cebd0853c05b7c2d450f72660336795d700d3682), [`17e4a4a`](https://github.com/mastra-ai/mastra/commit/17e4a4a5aaef5eb19d28e376693baf9cfd2d7f59), [`aa5aa68`](https://github.com/mastra-ai/mastra/commit/aa5aa68c48f75f9dfef983bc0f731168511548be), [`aa5aa68`](https://github.com/mastra-ai/mastra/commit/aa5aa68c48f75f9dfef983bc0f731168511548be), [`aa5aa68`](https://github.com/mastra-ai/mastra/commit/aa5aa68c48f75f9dfef983bc0f731168511548be), [`bb7db14`](https://github.com/mastra-ai/mastra/commit/bb7db1443e884479d2a500770f33817216338715), [`bb7db14`](https://github.com/mastra-ai/mastra/commit/bb7db1443e884479d2a500770f33817216338715), [`bb7db14`](https://github.com/mastra-ai/mastra/commit/bb7db1443e884479d2a500770f33817216338715), [`863d020`](https://github.com/mastra-ai/mastra/commit/863d020ab23456d692bb27f219b390a3df05105a), [`0258a84`](https://github.com/mastra-ai/mastra/commit/0258a84c9caf11eb5ec484ab66eff546439b3799), [`e68f1e4`](https://github.com/mastra-ai/mastra/commit/e68f1e4fded15b0f66038a38e75f2ce81d31993b), [`8790526`](https://github.com/mastra-ai/mastra/commit/8790526bbe5abb86215f3b10a78072859919ea6b), [`ca8ed55`](https://github.com/mastra-ai/mastra/commit/ca8ed55d505e93ca6196a149b6073c7836672d17), [`cebd085`](https://github.com/mastra-ai/mastra/commit/cebd0853c05b7c2d450f72660336795d700d3682), [`73f7a65`](https://github.com/mastra-ai/mastra/commit/73f7a65043848a50298f55a0405648cc8985ac84), [`863d020`](https://github.com/mastra-ai/mastra/commit/863d020ab23456d692bb27f219b390a3df05105a), [`9fd6cb2`](https://github.com/mastra-ai/mastra/commit/9fd6cb280edbac7804e203b0bc41c11918e598cd), [`cec8a1e`](https://github.com/mastra-ai/mastra/commit/cec8a1e7ffaefa70862035ef001702634a2f87d3), [`326e7f2`](https://github.com/mastra-ai/mastra/commit/326e7f2a251be730e1de67def2ee07519b8cd6c4), [`d26d0ef`](https://github.com/mastra-ai/mastra/commit/d26d0efa440007b89516fe17d716cd2ddeb654b8), [`753fa72`](https://github.com/mastra-ai/mastra/commit/753fa728a7ae8fe2f066d87bd57eb37a6e942862), [`1b6cad1`](https://github.com/mastra-ai/mastra/commit/1b6cad1368e932140c78f077aed70702340952c7), [`c7ed506`](https://github.com/mastra-ai/mastra/commit/c7ed50626e261d542fb0b75a3d4cce03c46f5fbf), [`2bd4222`](https://github.com/mastra-ai/mastra/commit/2bd4222279081408137efb219c5495934ab1aad6), [`436ce1f`](https://github.com/mastra-ai/mastra/commit/436ce1fab4f03bdec6884ac8b46d3219ac84a1f0), [`720f226`](https://github.com/mastra-ai/mastra/commit/720f2266a6a15a18896bd17d44e4591cb4e334f8), [`195eb99`](https://github.com/mastra-ai/mastra/commit/195eb99712c03b57a315024dc7fc9f3f993e7273)]:
  - @mastra/core@1.90.0-alpha.0
  - @mastra/client-js@1.65.1-alpha.0
  - @mastra/libsql@1.34.1-alpha.0
  - @mastra/pg@1.40.2-alpha.0
  - @mastra/platform-workspace@2.1.0-alpha.0
  - @mastra/redis@1.5.0-alpha.0

## 0.4.1

### Patch Changes

- `PlatformBrowser` does not support the new `args` launch option from `AgentBrowser`. Hosted browsers run remotely and can't take local Chromium launch flags, so `args` is left out of `PlatformBrowser` options and passing it directly in the options object is a type error. ([#32841](https://github.com/mastra-ai/mastra/pull/32841))

- Updated dependencies [[`5b66c54`](https://github.com/mastra-ai/mastra/commit/5b66c5477d8d7a5a3cca279fbc74f02fef26a9ef), [`a962ac1`](https://github.com/mastra-ai/mastra/commit/a962ac14fe245a559f6e9fb38428266641a6457a), [`92fa261`](https://github.com/mastra-ai/mastra/commit/92fa261798c93cefd48ca42c4883c7f8babd82b4), [`a4e853b`](https://github.com/mastra-ai/mastra/commit/a4e853b3cf4ede563d7a5645d54785ac2e72b7cc), [`5ffb62f`](https://github.com/mastra-ai/mastra/commit/5ffb62fa6f6f2122499c8fc7396b6b9bfb475f7d), [`5ffb62f`](https://github.com/mastra-ai/mastra/commit/5ffb62fa6f6f2122499c8fc7396b6b9bfb475f7d), [`5ffb62f`](https://github.com/mastra-ai/mastra/commit/5ffb62fa6f6f2122499c8fc7396b6b9bfb475f7d), [`7b0c0ec`](https://github.com/mastra-ai/mastra/commit/7b0c0ecfb235f059113349a3de2503bb5d2a662e), [`7679b75`](https://github.com/mastra-ai/mastra/commit/7679b75d00396875e2ace96d520b8ef293d6b77e), [`ef4fcbe`](https://github.com/mastra-ai/mastra/commit/ef4fcbe86982da021710dc28976eb50059413ef3), [`92fa261`](https://github.com/mastra-ai/mastra/commit/92fa261798c93cefd48ca42c4883c7f8babd82b4), [`c0a0df9`](https://github.com/mastra-ai/mastra/commit/c0a0df9a1a2f1febc55b48e203eb97967c752149), [`bc8c7c3`](https://github.com/mastra-ai/mastra/commit/bc8c7c3adacbaa9525d1b0e9e4ee3af241a26190), [`fc7f124`](https://github.com/mastra-ai/mastra/commit/fc7f1243d234399bbca39bf65ee56c21b7cdeae0), [`47875d6`](https://github.com/mastra-ai/mastra/commit/47875d6562b3e18cf258965f163ab9789e80727a), [`978a71e`](https://github.com/mastra-ai/mastra/commit/978a71e47c9a0960c836dd129c4af4b52da97fbc), [`674b7a9`](https://github.com/mastra-ai/mastra/commit/674b7a93b840e640f0351a3edb5ebd2179f85ff7), [`d51fe2b`](https://github.com/mastra-ai/mastra/commit/d51fe2b40998e06c00606d2df6910c0764e0185b), [`1e6b6b4`](https://github.com/mastra-ai/mastra/commit/1e6b6b4b8acdf4b75c0c0dda2f3c99a38a115ad8), [`14a6df2`](https://github.com/mastra-ai/mastra/commit/14a6df23e134c0de7f3d2eee54551c676e7d6ceb), [`932c523`](https://github.com/mastra-ai/mastra/commit/932c5230018b39469600d7579472f325f122af52), [`03fead4`](https://github.com/mastra-ai/mastra/commit/03fead486e9802aaed5ff038358fcddc2bd3e922), [`e62016a`](https://github.com/mastra-ai/mastra/commit/e62016af1f52f82a511247f0694f77fc15182833)]:
  - @mastra/core@1.89.0
  - @mastra/client-js@1.65.0
  - @mastra/pg@1.40.1
  - @mastra/platform-workspace@2.0.1
  - @mastra/agent-browser@0.8.0
  - @mastra/libsql@1.34.0

## 0.4.1-alpha.1

### Patch Changes

- Updated dependencies [[`978a71e`](https://github.com/mastra-ai/mastra/commit/978a71e47c9a0960c836dd129c4af4b52da97fbc)]:
  - @mastra/platform-workspace@2.0.1-alpha.1

## 0.4.1-alpha.0

### Patch Changes

- `PlatformBrowser` does not support the new `args` launch option from `AgentBrowser`. Hosted browsers run remotely and can't take local Chromium launch flags, so `args` is left out of `PlatformBrowser` options and passing it directly in the options object is a type error. ([#32841](https://github.com/mastra-ai/mastra/pull/32841))

- Updated dependencies [[`5b66c54`](https://github.com/mastra-ai/mastra/commit/5b66c5477d8d7a5a3cca279fbc74f02fef26a9ef), [`a962ac1`](https://github.com/mastra-ai/mastra/commit/a962ac14fe245a559f6e9fb38428266641a6457a), [`92fa261`](https://github.com/mastra-ai/mastra/commit/92fa261798c93cefd48ca42c4883c7f8babd82b4), [`a4e853b`](https://github.com/mastra-ai/mastra/commit/a4e853b3cf4ede563d7a5645d54785ac2e72b7cc), [`5ffb62f`](https://github.com/mastra-ai/mastra/commit/5ffb62fa6f6f2122499c8fc7396b6b9bfb475f7d), [`5ffb62f`](https://github.com/mastra-ai/mastra/commit/5ffb62fa6f6f2122499c8fc7396b6b9bfb475f7d), [`5ffb62f`](https://github.com/mastra-ai/mastra/commit/5ffb62fa6f6f2122499c8fc7396b6b9bfb475f7d), [`7b0c0ec`](https://github.com/mastra-ai/mastra/commit/7b0c0ecfb235f059113349a3de2503bb5d2a662e), [`7679b75`](https://github.com/mastra-ai/mastra/commit/7679b75d00396875e2ace96d520b8ef293d6b77e), [`ef4fcbe`](https://github.com/mastra-ai/mastra/commit/ef4fcbe86982da021710dc28976eb50059413ef3), [`92fa261`](https://github.com/mastra-ai/mastra/commit/92fa261798c93cefd48ca42c4883c7f8babd82b4), [`c0a0df9`](https://github.com/mastra-ai/mastra/commit/c0a0df9a1a2f1febc55b48e203eb97967c752149), [`bc8c7c3`](https://github.com/mastra-ai/mastra/commit/bc8c7c3adacbaa9525d1b0e9e4ee3af241a26190), [`fc7f124`](https://github.com/mastra-ai/mastra/commit/fc7f1243d234399bbca39bf65ee56c21b7cdeae0), [`47875d6`](https://github.com/mastra-ai/mastra/commit/47875d6562b3e18cf258965f163ab9789e80727a), [`674b7a9`](https://github.com/mastra-ai/mastra/commit/674b7a93b840e640f0351a3edb5ebd2179f85ff7), [`d51fe2b`](https://github.com/mastra-ai/mastra/commit/d51fe2b40998e06c00606d2df6910c0764e0185b), [`1e6b6b4`](https://github.com/mastra-ai/mastra/commit/1e6b6b4b8acdf4b75c0c0dda2f3c99a38a115ad8), [`14a6df2`](https://github.com/mastra-ai/mastra/commit/14a6df23e134c0de7f3d2eee54551c676e7d6ceb), [`932c523`](https://github.com/mastra-ai/mastra/commit/932c5230018b39469600d7579472f325f122af52), [`03fead4`](https://github.com/mastra-ai/mastra/commit/03fead486e9802aaed5ff038358fcddc2bd3e922), [`e62016a`](https://github.com/mastra-ai/mastra/commit/e62016af1f52f82a511247f0694f77fc15182833)]:
  - @mastra/core@1.89.0-alpha.0
  - @mastra/client-js@1.65.0-alpha.0
  - @mastra/pg@1.40.1-alpha.0
  - @mastra/platform-workspace@2.0.1-alpha.0
  - @mastra/agent-browser@0.8.0-alpha.0
  - @mastra/libsql@1.34.0

## 0.4.0

### Minor Changes

- A sandbox from `getSandbox()` that is destroyed while you use it is no longer replaced by a new one. Its commands and file calls now throw a `SandboxError` with code `SANDBOX_REATTACH_FAILED` where they used to throw `SandboxDestroyedError`, and every later call fails the same way. ([#32749](https://github.com/mastra-ai/mastra/pull/32749))

  ```ts
  // Before
  if (error instanceof SandboxDestroyedError) {
    // ...
  }

  // After
  if (error instanceof SandboxError && error.code === 'SANDBOX_REATTACH_FAILED') {
    // ...
  }
  ```

- Added hosted browsers to `MastraPlatform` and `MastraProject`. `createBrowser()` returns a `PlatformBrowser` for the project, and `browsers` lists, ends, and reports on its browser sessions (CDP and live view URLs, activity, recordings, usage, capabilities). ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  ```ts
  const agent = new Agent({
    id: 'browser-agent',
    name: 'Browser agent',
    model: 'openai/gpt-4o-mini',
    browser: platform.createBrowser({ environmentId: 'env_123' }),
  });

  const sessions = await platform.browsers.list('env_123');
  const { url } = await platform.browsers.liveView(sessions[0].id);
  ```

  `@mastra/platform-workspace` now exports the `PlatformRequestOptions` type.

- Added `project.datasets` to `MastraProject`, for a Platform project's datasets and experiments. It has the same methods as `mastra.datasets`, and its datasets have the same methods as core's `Dataset`, so code written for `mastra.datasets` works with `{ datasets: project.datasets }`. ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  Run experiments from your own code and save them to the project: create an experiment, submit each item's result with its scores, and finalize it. The results show in Studio, and `compareExperiments` puts experiments of one dataset side by side, item by item.

  ```ts
  import { MastraProject } from '@mastra/platform';

  const project = new MastraProject({ accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN });
  const dataset = await project.datasets.get({ id: 'ds_123' });

  const { version } = await dataset.getDetails();
  const { experimentId } = await dataset.createExperiment({ name: 'baseline', version });
  // A version on its own returns every item at that version, as an array.
  const snapshotItems = await dataset.listItems({ version });
  for (const item of Array.isArray(snapshotItems) ? snapshotItems : snapshotItems.items) {
    const output = await answer(item.input);
    await dataset.submitExperimentResult({
      experimentId,
      itemId: item.id,
      output,
      scores: [{ scorerId: 'accuracy', score: output === item.groundTruth ? 1 : 0 }],
      completedAt: new Date(),
    });
  }
  await dataset.finalizeExperiment({ experimentId });

  const { items } = await project.datasets.compareExperiments({ experimentIds: [experimentId, previousExperimentId] });
  ```

  `startExperiment` isn't supported yet. It, and other options the Platform can't honor such as a caller-chosen dataset `id`, throw a `MastraPlatformError` instead of being ignored.

- Added environment management to `MastraPlatform` and `MastraProject`. `project.environments` now gets, updates, deletes and restores environments, sets and removes some of their variables without touching the rest, restarts the deployed server, and reads deploys and their logs. ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  ```ts
  await project.environments.setVars(environmentId, { LOG_LEVEL: 'debug' });
  // Restarting needs a deployed server; an environment that was never deployed refuses it.
  await project.environments.restart(environmentId);

  const [latest] = await project.environments.listDeploys(environmentId);
  console.log(latest.status, await project.environments.deployLogs(environmentId, latest.id));
  ```

- Added Mastra Gateway management to `MastraPlatform` and `MastraProject`. `project.gateway` creates, updates and revokes the project's Gateway API keys, reports what a key with a spend limit has spent, lists the models keys can call, and totals the project's Gateway usage. ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  ```ts
  const { keyId, apiKey } = await project.gateway.createKey({
    label: 'support-backend',
    allowedModels: ['openai/gpt-5-mini'],
    spendLimit: { limitUsd: '50', reset: { every: 1, unit: 'month' } },
  });

  const budget = await project.gateway.keyBudget(keyId); // null without a spend limit
  const byModel = await project.gateway.usage({ from: '2026-11-01', to: '2026-11-30', groupBy: 'model' });
  ```

- Added `sandboxes.exec()` to run a command in a sandbox through the Platform and get its output. No connection to the sandbox is opened from your process. ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  Sandboxes from `createSandbox` and `getSandbox`, and file systems from `getFilesystem`, run on E2B, whatever `SANDBOX_PROVIDER` is set to.

  ```ts
  const result = await platform.sandboxes.exec(sandboxId, 'npm test', { cwd: 'app', timeoutSeconds: 120 });
  console.log(result.exitCode, result.stdout);
  ```

- Added `MastraPlatform`, a client for a Mastra Platform project: create and run managed agents, and reach the project's memory, knowledge, connected accounts, and sandboxes with one project access token. ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  ```ts
  import { MastraPlatform } from '@mastra/platform';

  const platform = new MastraPlatform({ accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN });

  // Once per project, before its first managed agent (or run `mastra agents setup`).
  await platform.setupAgents();

  const agent = await platform.createAgent({
    name: 'Support',
    instructions: 'Answer billing questions.',
    model: 'openai/gpt-5-mini',
  });

  const response = await agent.stream('Where is my invoice?', {
    memory: { thread: 'thread-1', resource: 'user-1' },
  });
  // The reply is saved when the run finishes.
  console.log(await response.text);

  const { messages } = await agent.listMessages('thread-1', { resourceId: 'user-1' });
  ```

  A managed agent is a Mastra `Agent`: register it in `new Mastra({ agents })`, give it to another agent as a sub-agent, or run it as a workflow step. Agents can also be read, listed, updated, and deleted. Each run acts for an end user: pass `memory.resource` or `resourceId`.

  A managed agent also reports what it runs with on the Platform. `listTools()` returns its tools; calling one runs it on the Platform for the end user. `getModel()` returns its model, which runs locally through the Mastra Gateway when `MASTRA_GATEWAY_API_KEY` is set. `getMemory()` returns the Platform Memory its conversations are saved in, or `undefined` when the project's managed agents have no memory. When a managed agent runs as a sub-agent, its conversation is saved once, not again by the supervisor.

  ```ts
  const memory = platform.getMemory({ instanceId: 'mem_123' });
  const knowledge = platform.getKnowledge({ instanceId: 'kn_123' });

  const { connectionId } = await platform.connect.withResource('user-1').createConnectSession('github');

  const sandbox = await platform.createSandbox({ environmentId: 'env_123' });
  const { stdout } = await sandbox.executeCommand('ls', ['-la']);

  const filesystem = await platform.getFilesystem('bucket_123');
  const storage = await platform.getStorage('db_123');
  ```

  Each is the framework type it stands in for (`MastraMemory`, `Knowledge`, `MastraSandbox`, `MastraFilesystem`, `MastraStorage`), and `connect` is `@mastra/connect`'s `ConnectClient`. `getStorage` needs the store for the database's kind installed: `@mastra/libsql`, `@mastra/pg`, or `@mastra/redis`.

  The same client provisions projects for an organization member: create projects and environments, and Memory instances, Knowledge instances, databases, and file systems in them. `getProject(id)` returns a `MastraProject` for one project, so its calls don't take the project ID.

  ```ts
  const platform = new MastraPlatform({ accessToken: process.env.MASTRA_API_TOKEN, organizationId: 'org_123' });
  const { id } = await platform.projects.create({ name: 'Support Desk' });
  const project = platform.getProject(id);
  await project.setupAgents();

  const memory = await project.memoryInstances.create({ name: 'support-memory' });
  await project.memoryInstances.waitUntilReady(memory.id);
  ```

### Patch Changes

- PlatformKnowledge forwards Core's batched pin reads, `getPagesAtPaths` and `listPinsByTier`, so an agent turn's pinned context costs fewer requests. Against a Knowledge service that doesn't have them yet, the client answers from the single-item operations once and then lets Core read item by item. ([#32065](https://github.com/mastra-ai/mastra/pull/32065))

- Fixed how `PlatformAgent` runs handle several options: ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  - `(await agent.stream(prompt, { structuredOutput })).object` now resolves to the object instead of `undefined`.
  - A `PlatformAgent` registered in a Mastra server with fine-grained authorization now checks the caller's `agents:execute` permission before the run is sent to the Platform.
  - `requireToolApproval` now throws, instead of being ignored and letting tools run without approval.
  - `onError` is now called when a run fails on the Platform.

- Managed agent runs and tool calls no longer send the signed-in user, their roles or their permissions to Mastra Platform. The server's auth middleware stores these in the request context, and `PlatformAgent` now leaves them out the same way workflow resume does. Your own request-context values still travel. ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

- Fixed several `MastraPlatform` and `MastraProject` edge cases: ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  - `agent.update()` no longer leaves you unsure whether a change was published. When the update is published but reloading the agent's tools fails, it throws a `MastraPlatformError` holding the published agent, and the new `agent.refreshTools()` retries the reload without publishing again. Overlapping updates keep the newest tools.

    ```ts
    import { MastraPlatformError } from '@mastra/platform';

    try {
      await agent.update({ instructions: 'Answer billing and refund questions.' });
    } catch (error) {
      // The change is published; only reloading its tools failed. Retry that alone.
      if (error instanceof MastraPlatformError && error.body) await agent.refreshTools();
      else throw error;
    }
    ```

  - When `createAgent()` creates the agent but can't read it back, the error now holds the new agent's ID.
  - `getProject(id)` keeps the organization and API URL the client resolved, even if the environment variables change later.
  - `waitUntilReady()` now gives up at its deadline even when a status check hangs.
  - A project's memory client always uses that project's credentials, `getSandbox('')` is refused, and an unsupported `SANDBOX_PROVIDER` value no longer breaks project services.
  - `dataset.listItems({ version, orderBy })` keeps the order asked for, and `datasets.list({ filters: { targetIds: [] } })` filters nothing out, as in core.
  - `gateway.updateKey(keyId, { expectedRevision: '' })` sends the empty revision instead of the current one.
  - `PlatformDataset`'s `startExperiment`, `startExperimentAsync`, and `runExperimentItem` accept the same arguments as `Dataset`'s, so calls type-check before they throw.
  - A managed agent run that fails now rejects with the run's error even when your `onError` throws, and its failure is logged to the agent's logger (as with a local agent) instead of a separate console logger.

- Fixed `PlatformMemory.updateThreadMetadata` undoing a thread rename made while it ran. It saved the whole thread it had read, old title included. It now sends only the merged metadata, and returns `null` for a thread deleted after the read. ([#32267](https://github.com/mastra-ai/mastra/pull/32267))

- Updated dependencies [[`d4097b0`](https://github.com/mastra-ai/mastra/commit/d4097b040d8bb78f5b3603d20197c81446b0f431), [`0b3ae46`](https://github.com/mastra-ai/mastra/commit/0b3ae4693c43b8c897bd52cb30627d95adc72aca), [`6933bea`](https://github.com/mastra-ai/mastra/commit/6933beac61e8fcdee63ac951a351cdd2efa06eb1), [`f713d34`](https://github.com/mastra-ai/mastra/commit/f713d34d466545f48a02ccd58a06f1b72370cefc), [`b15906f`](https://github.com/mastra-ai/mastra/commit/b15906f76933bc095c4de110b17084fa775f2efd), [`74b4613`](https://github.com/mastra-ai/mastra/commit/74b461344300f563c5b0201047a958d76afd4d1d), [`0bb5a7b`](https://github.com/mastra-ai/mastra/commit/0bb5a7bec594f5061c6b94889641145a70da6283), [`5f831b4`](https://github.com/mastra-ai/mastra/commit/5f831b4b1aebe87d27ac0d50ff64ede41bbde523), [`5cbf370`](https://github.com/mastra-ai/mastra/commit/5cbf3700480bd1198880f6fbccf34338c0a40dfd), [`171274b`](https://github.com/mastra-ai/mastra/commit/171274b4e2386f7d867c2da0a92b96d8097eb2e9), [`5897470`](https://github.com/mastra-ai/mastra/commit/589747091082e3c9530e5318e59c27411a314e77), [`0fff81a`](https://github.com/mastra-ai/mastra/commit/0fff81aed7e3f1cd0e3f47f15ceadb96228e73c6), [`467987f`](https://github.com/mastra-ai/mastra/commit/467987fdbbbe0fcba2c11c2621986e488b2b0686), [`001e597`](https://github.com/mastra-ai/mastra/commit/001e5979f357e283a14c60902c1c5ea3a2f2825b), [`6040967`](https://github.com/mastra-ai/mastra/commit/6040967f04e77ad9614b2dc23c736b70d1751eee), [`6d12cb4`](https://github.com/mastra-ai/mastra/commit/6d12cb444bfab97a9f45378e784e0a5f2e594154), [`6942535`](https://github.com/mastra-ai/mastra/commit/694253537f56f74d7868aa922e35f14400f2fb32), [`775b68c`](https://github.com/mastra-ai/mastra/commit/775b68ced9b9ff7faae9a0699fedb4b629cbe827), [`80d49e3`](https://github.com/mastra-ai/mastra/commit/80d49e35ba424e0fcda8b2299c93f1e271422b4d), [`9d7b811`](https://github.com/mastra-ai/mastra/commit/9d7b81121c50f1e31598bb1087ba5d0e93d07939), [`51d5e23`](https://github.com/mastra-ai/mastra/commit/51d5e231b62ea9af9e3385d0f641966f5bd9a1b4), [`603a3b0`](https://github.com/mastra-ai/mastra/commit/603a3b00d8caa41608af68e49c29a7d4d875a6cf), [`eb84cbd`](https://github.com/mastra-ai/mastra/commit/eb84cbd79af80c0748498131a848f4b269cf59e6), [`a620062`](https://github.com/mastra-ai/mastra/commit/a6200624911d83e0e22ead2bfadc2626aed98db3), [`bc8d1a8`](https://github.com/mastra-ai/mastra/commit/bc8d1a810d6054eb719b38ef4d349be3173b9c63), [`56ec86b`](https://github.com/mastra-ai/mastra/commit/56ec86b71613ccf3526df9522c60d3d67b626c9b), [`56ec86b`](https://github.com/mastra-ai/mastra/commit/56ec86b71613ccf3526df9522c60d3d67b626c9b), [`a8a7605`](https://github.com/mastra-ai/mastra/commit/a8a7605629639140b39a41dfe0d18ff1b78565fc), [`a8a7605`](https://github.com/mastra-ai/mastra/commit/a8a7605629639140b39a41dfe0d18ff1b78565fc), [`b8e38b9`](https://github.com/mastra-ai/mastra/commit/b8e38b9de090542c1d2719228fdf805dc3a68581), [`be6e6b1`](https://github.com/mastra-ai/mastra/commit/be6e6b15d826e3d2bc91cdf7f5544210c791216a), [`1b9b690`](https://github.com/mastra-ai/mastra/commit/1b9b690ce6f5ee865e3a8d64d35926d6f12049bd), [`ecf73cb`](https://github.com/mastra-ai/mastra/commit/ecf73cb64bc6eb1299c85dc8e4b7d7b353800e97), [`cc7bf11`](https://github.com/mastra-ai/mastra/commit/cc7bf1116dbfc299d9bc7b0a50c8aba45006dfe3), [`5753939`](https://github.com/mastra-ai/mastra/commit/5753939fa2911a80a35534c6c0d9ed6603517d01), [`2b18d8c`](https://github.com/mastra-ai/mastra/commit/2b18d8c0de765d17daf07dd5094cd3e0936d47e7), [`b591ba5`](https://github.com/mastra-ai/mastra/commit/b591ba5849d950f917fa2bcb8e262b698bc4d86a), [`79e3ba4`](https://github.com/mastra-ai/mastra/commit/79e3ba4e563ae28bade0f2a02d88c4d74660146d), [`cdf256f`](https://github.com/mastra-ai/mastra/commit/cdf256f1aa326f354dfe8f958cc191d262bc62f1), [`b92c7ed`](https://github.com/mastra-ai/mastra/commit/b92c7ed7633d3ddaa5828063d6fdec97f5796b3e), [`9f69314`](https://github.com/mastra-ai/mastra/commit/9f6931419805733adb7f25061b3fe43b5184373e), [`9f69314`](https://github.com/mastra-ai/mastra/commit/9f6931419805733adb7f25061b3fe43b5184373e), [`3dcea24`](https://github.com/mastra-ai/mastra/commit/3dcea24ddcef46d029a162cff56e1240034ddd3a), [`a1700eb`](https://github.com/mastra-ai/mastra/commit/a1700ebc5f90ca3697b4410aa6fe16d22760c027), [`36c23b4`](https://github.com/mastra-ai/mastra/commit/36c23b49132903f9f0f3f2086070313c56805ebf), [`007a1b0`](https://github.com/mastra-ai/mastra/commit/007a1b0b07adb339fd56432792bd9d666541ea0f), [`467987f`](https://github.com/mastra-ai/mastra/commit/467987fdbbbe0fcba2c11c2621986e488b2b0686), [`68e7991`](https://github.com/mastra-ai/mastra/commit/68e7991988f47f09f7ae2b8c9a21da3db457edc4), [`166a7ce`](https://github.com/mastra-ai/mastra/commit/166a7ce3e9e16e8291ea90cd99631809ab6f5dd2), [`5cc43b1`](https://github.com/mastra-ai/mastra/commit/5cc43b155f9f11ed0f6d7b0fcd8a1e026407e9f1), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`6ac6d1d`](https://github.com/mastra-ai/mastra/commit/6ac6d1d258a0d9a9b21716469b97d4e303e53aa6), [`0c5e4c3`](https://github.com/mastra-ai/mastra/commit/0c5e4c3b4e12aae32e51ccdd6f03245df690bd22), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`b2bb835`](https://github.com/mastra-ai/mastra/commit/b2bb8356fef9f2cd053e86e82e5109d0c7e5fcbe), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`7e32655`](https://github.com/mastra-ai/mastra/commit/7e326558c1bdec0b80c84a5cc8842f33aa8a2873), [`f41b669`](https://github.com/mastra-ai/mastra/commit/f41b6698de2c7a2df2153e469617f2857925e3c2), [`7e32655`](https://github.com/mastra-ai/mastra/commit/7e326558c1bdec0b80c84a5cc8842f33aa8a2873), [`7e32655`](https://github.com/mastra-ai/mastra/commit/7e326558c1bdec0b80c84a5cc8842f33aa8a2873), [`24b3f40`](https://github.com/mastra-ai/mastra/commit/24b3f40a8d4bf6faedcdf76871aa8c3b58055099), [`24b3f40`](https://github.com/mastra-ai/mastra/commit/24b3f40a8d4bf6faedcdf76871aa8c3b58055099), [`55be849`](https://github.com/mastra-ai/mastra/commit/55be8494dd5dbbcc38c192bad4d8bad4434eac2b), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`55be849`](https://github.com/mastra-ai/mastra/commit/55be8494dd5dbbcc38c192bad4d8bad4434eac2b), [`0fc8f8c`](https://github.com/mastra-ai/mastra/commit/0fc8f8c5effecf351a20b227e5edfcc02c6e492a), [`0c5e4c3`](https://github.com/mastra-ai/mastra/commit/0c5e4c3b4e12aae32e51ccdd6f03245df690bd22), [`3e79b09`](https://github.com/mastra-ai/mastra/commit/3e79b09d6cc30b117386c34480386e04bd23993b), [`c5cc8eb`](https://github.com/mastra-ai/mastra/commit/c5cc8ebe039506a64e9068976c5f66f73fc1e238), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`c5cc8eb`](https://github.com/mastra-ai/mastra/commit/c5cc8ebe039506a64e9068976c5f66f73fc1e238), [`c5cc8eb`](https://github.com/mastra-ai/mastra/commit/c5cc8ebe039506a64e9068976c5f66f73fc1e238), [`c5cc8eb`](https://github.com/mastra-ai/mastra/commit/c5cc8ebe039506a64e9068976c5f66f73fc1e238), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`5d154bc`](https://github.com/mastra-ai/mastra/commit/5d154bc6b3b9cc323b2890bcd7bbf76e5de1f145), [`60d149f`](https://github.com/mastra-ai/mastra/commit/60d149f9f4ecba8a545041d8a61f768344d8377a), [`002f7c2`](https://github.com/mastra-ai/mastra/commit/002f7c27297b57b3f7e6391c82e0c29767f95a5c), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`c5cc8eb`](https://github.com/mastra-ai/mastra/commit/c5cc8ebe039506a64e9068976c5f66f73fc1e238), [`23b38f5`](https://github.com/mastra-ai/mastra/commit/23b38f561f69b6c97c58d72a5eb9df0d52e19408), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`002f7c2`](https://github.com/mastra-ai/mastra/commit/002f7c27297b57b3f7e6391c82e0c29767f95a5c), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`23b38f5`](https://github.com/mastra-ai/mastra/commit/23b38f561f69b6c97c58d72a5eb9df0d52e19408), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`23b38f5`](https://github.com/mastra-ai/mastra/commit/23b38f561f69b6c97c58d72a5eb9df0d52e19408), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`a96a4a2`](https://github.com/mastra-ai/mastra/commit/a96a4a228d2bc7b3c5d793f3807dd7e3d56d9138), [`f41b669`](https://github.com/mastra-ai/mastra/commit/f41b6698de2c7a2df2153e469617f2857925e3c2), [`f41b669`](https://github.com/mastra-ai/mastra/commit/f41b6698de2c7a2df2153e469617f2857925e3c2), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`7e32655`](https://github.com/mastra-ai/mastra/commit/7e326558c1bdec0b80c84a5cc8842f33aa8a2873), [`071e8c9`](https://github.com/mastra-ai/mastra/commit/071e8c96a84c8e13e53aac8ca4ff3c34b21f5d4c), [`fbbab49`](https://github.com/mastra-ai/mastra/commit/fbbab49cc3bfe466d032b12963253a72d4e98c4d), [`80d49e3`](https://github.com/mastra-ai/mastra/commit/80d49e35ba424e0fcda8b2299c93f1e271422b4d), [`80d49e3`](https://github.com/mastra-ai/mastra/commit/80d49e35ba424e0fcda8b2299c93f1e271422b4d), [`edd08ee`](https://github.com/mastra-ai/mastra/commit/edd08eec34f54ab1f886f18512828251963ddc27), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`28664c2`](https://github.com/mastra-ai/mastra/commit/28664c2afb7258994a7019a1932abf3c687d708b), [`b685438`](https://github.com/mastra-ai/mastra/commit/b68543805ca431c9d0b1e060f8b020ad70c94fe3), [`a298c10`](https://github.com/mastra-ai/mastra/commit/a298c10755a6ca64f916464e4eee0fcb4b5dd604), [`9bab78a`](https://github.com/mastra-ai/mastra/commit/9bab78af4e9766197d4c0d5f6d672e5d2e48e64b), [`a331882`](https://github.com/mastra-ai/mastra/commit/a331882d0e9d61666c0606100c0c6ba750bd99c8), [`b2e953f`](https://github.com/mastra-ai/mastra/commit/b2e953fd8be265797eea665a0fd3b247f9a84b15), [`3355457`](https://github.com/mastra-ai/mastra/commit/335545787a5047201ed1875328b6e7319f78a0e0), [`4c92aed`](https://github.com/mastra-ai/mastra/commit/4c92aed7accf4797c81d07315243b6fabcfd8ebe), [`8959528`](https://github.com/mastra-ai/mastra/commit/8959528b5c97a7dd9153eab682f7590f3b93d61e), [`004a05b`](https://github.com/mastra-ai/mastra/commit/004a05bd90e2db62b760cafd0f87a43648537478), [`de3c4ee`](https://github.com/mastra-ai/mastra/commit/de3c4ee67525e2058db7fd3b1276f3412ef758c9), [`0b3ae46`](https://github.com/mastra-ai/mastra/commit/0b3ae4693c43b8c897bd52cb30627d95adc72aca), [`8ce9eb2`](https://github.com/mastra-ai/mastra/commit/8ce9eb2426c3e784f58be0d4c6f4cd7add6bc2bc), [`dc37a6b`](https://github.com/mastra-ai/mastra/commit/dc37a6b10471b28f28bdc054c76d9d752d672d67), [`3922edf`](https://github.com/mastra-ai/mastra/commit/3922edf1c4ae0747b260180f41fc55af8182fcb4), [`0692d63`](https://github.com/mastra-ai/mastra/commit/0692d63d818effaa08df8e81d29e1b7541f75e40), [`cfc94ad`](https://github.com/mastra-ai/mastra/commit/cfc94ad261e873e244e950d06590ef8fc4e6bc6c), [`91aac8f`](https://github.com/mastra-ai/mastra/commit/91aac8f1818496b193e2fe295646e0f8596f6e6a), [`bc01016`](https://github.com/mastra-ai/mastra/commit/bc01016f5a1b343bde2296b085358c55e9f10feb), [`933841a`](https://github.com/mastra-ai/mastra/commit/933841a9f54ef944090a812d9dd092fc160e2d9a), [`12d05ca`](https://github.com/mastra-ai/mastra/commit/12d05caaa7446beb1ae2ae39dfae24762b4797bc), [`5897470`](https://github.com/mastra-ai/mastra/commit/589747091082e3c9530e5318e59c27411a314e77), [`a1700eb`](https://github.com/mastra-ai/mastra/commit/a1700ebc5f90ca3697b4410aa6fe16d22760c027), [`bc3b457`](https://github.com/mastra-ai/mastra/commit/bc3b457cdffe078952c45e144fa1e39ecd15677f), [`9b115fe`](https://github.com/mastra-ai/mastra/commit/9b115feb9d0d0f375d82f9bb075ca574ec90651b), [`0d798da`](https://github.com/mastra-ai/mastra/commit/0d798dab62607d73b05819b637d4e8ee01542c94), [`5dea390`](https://github.com/mastra-ai/mastra/commit/5dea39087e5355437e2eee965b23ba2c66463004), [`975fb0d`](https://github.com/mastra-ai/mastra/commit/975fb0dec6235ba9841c42b4a3c7b9d2a0bd20f6), [`975fb0d`](https://github.com/mastra-ai/mastra/commit/975fb0dec6235ba9841c42b4a3c7b9d2a0bd20f6), [`23b38f5`](https://github.com/mastra-ai/mastra/commit/23b38f561f69b6c97c58d72a5eb9df0d52e19408), [`7094b86`](https://github.com/mastra-ai/mastra/commit/7094b86b968072c946e2477f55926f648e364cbc), [`28f90fb`](https://github.com/mastra-ai/mastra/commit/28f90fb52911722620359550e8774fa60b6a6d41), [`54fbace`](https://github.com/mastra-ai/mastra/commit/54fbacebe4cd140ca248eb30822ad21d5da6c832), [`946fc32`](https://github.com/mastra-ai/mastra/commit/946fc32862fa4fbab435085185fe0edd4e8ce733), [`4a06148`](https://github.com/mastra-ai/mastra/commit/4a06148e13cd469355b9e792a9315e7234892e9d), [`3eaae72`](https://github.com/mastra-ai/mastra/commit/3eaae72c333d65346aa2d4ab309cff12414e0b1c), [`5d27003`](https://github.com/mastra-ai/mastra/commit/5d27003b443b90cc65aae20aa0421fb22575a26e), [`2601469`](https://github.com/mastra-ai/mastra/commit/260146933860e703bf0a4ab43517dff3680144de), [`12d05ca`](https://github.com/mastra-ai/mastra/commit/12d05caaa7446beb1ae2ae39dfae24762b4797bc), [`cb07f65`](https://github.com/mastra-ai/mastra/commit/cb07f65ae58695d3328d7b601a642a871e305223), [`7b6a965`](https://github.com/mastra-ai/mastra/commit/7b6a965d7cb31084f60284df30f331f671a73358), [`9f69314`](https://github.com/mastra-ai/mastra/commit/9f6931419805733adb7f25061b3fe43b5184373e), [`467987f`](https://github.com/mastra-ai/mastra/commit/467987fdbbbe0fcba2c11c2621986e488b2b0686), [`933841a`](https://github.com/mastra-ai/mastra/commit/933841a9f54ef944090a812d9dd092fc160e2d9a), [`361c853`](https://github.com/mastra-ai/mastra/commit/361c853070915977d69afd4d82c4728184328b65), [`5753939`](https://github.com/mastra-ai/mastra/commit/5753939fa2911a80a35534c6c0d9ed6603517d01), [`30121c0`](https://github.com/mastra-ai/mastra/commit/30121c09186530b8def105a90d97fa3db5acd2e5), [`467987f`](https://github.com/mastra-ai/mastra/commit/467987fdbbbe0fcba2c11c2621986e488b2b0686), [`74ed8ec`](https://github.com/mastra-ai/mastra/commit/74ed8ecec16a589d2adcee19ca7f886e97fc0b8e), [`9b230de`](https://github.com/mastra-ai/mastra/commit/9b230de5b75d8b3d4bb86c51be8e0f4f4a391d22), [`d64707e`](https://github.com/mastra-ai/mastra/commit/d64707e11a8fe83734a8588003d86c61e8c58128), [`8ad4f8d`](https://github.com/mastra-ai/mastra/commit/8ad4f8d7d486eb89e70c1abbde95e2ef323e243b), [`96ea99e`](https://github.com/mastra-ai/mastra/commit/96ea99eb9004c61f2d4e594bc63c63c80fa3d33a), [`d333ff8`](https://github.com/mastra-ai/mastra/commit/d333ff8cf2a0eeb4338dfbc3c4587148db56420c), [`d1c69df`](https://github.com/mastra-ai/mastra/commit/d1c69df1d4227783c13b23dd5cf6ec9980ba9998), [`515b2e4`](https://github.com/mastra-ai/mastra/commit/515b2e421ccdd28605834a252c3349ed4ffbc2d9), [`6f9e7e8`](https://github.com/mastra-ai/mastra/commit/6f9e7e82408e6c466cae9cc2727f7d7b8a6a3ee8), [`7b6a965`](https://github.com/mastra-ai/mastra/commit/7b6a965d7cb31084f60284df30f331f671a73358), [`4d167db`](https://github.com/mastra-ai/mastra/commit/4d167db092d3e6af82991da99f31475202631290), [`d41b19d`](https://github.com/mastra-ai/mastra/commit/d41b19de4d1a357f26e92e406fd4ceb1449b7bf7), [`42c184e`](https://github.com/mastra-ai/mastra/commit/42c184eed72e6f5f5528c0ca4614ec84e368de03), [`bd11476`](https://github.com/mastra-ai/mastra/commit/bd11476b59b460559b3f200ff65c4a6b22c366ad), [`ed03b62`](https://github.com/mastra-ai/mastra/commit/ed03b622c9ab2056a80f54c175732c576b8f964c)]:
  - @mastra/core@1.88.0
  - @mastra/pg@1.40.0
  - @mastra/client-js@1.64.0
  - @mastra/platform-workspace@2.0.0
  - @mastra/libsql@1.34.0
  - @mastra/connect@1.6.1

## 0.4.0-alpha.10

### Minor Changes

- A sandbox from `getSandbox()` that is destroyed while you use it is no longer replaced by a new one. Its commands and file calls now throw a `SandboxError` with code `SANDBOX_REATTACH_FAILED` where they used to throw `SandboxDestroyedError`, and every later call fails the same way. ([#32749](https://github.com/mastra-ai/mastra/pull/32749))

  ```ts
  // Before
  if (error instanceof SandboxDestroyedError) {
    // ...
  }

  // After
  if (error instanceof SandboxError && error.code === 'SANDBOX_REATTACH_FAILED') {
    // ...
  }
  ```

### Patch Changes

- Updated dependencies [[`eb84cbd`](https://github.com/mastra-ai/mastra/commit/eb84cbd79af80c0748498131a848f4b269cf59e6), [`9f69314`](https://github.com/mastra-ai/mastra/commit/9f6931419805733adb7f25061b3fe43b5184373e), [`9f69314`](https://github.com/mastra-ai/mastra/commit/9f6931419805733adb7f25061b3fe43b5184373e), [`7e32655`](https://github.com/mastra-ai/mastra/commit/7e326558c1bdec0b80c84a5cc8842f33aa8a2873), [`7e32655`](https://github.com/mastra-ai/mastra/commit/7e326558c1bdec0b80c84a5cc8842f33aa8a2873), [`7e32655`](https://github.com/mastra-ai/mastra/commit/7e326558c1bdec0b80c84a5cc8842f33aa8a2873), [`7e32655`](https://github.com/mastra-ai/mastra/commit/7e326558c1bdec0b80c84a5cc8842f33aa8a2873), [`cfc94ad`](https://github.com/mastra-ai/mastra/commit/cfc94ad261e873e244e950d06590ef8fc4e6bc6c), [`9b115fe`](https://github.com/mastra-ai/mastra/commit/9b115feb9d0d0f375d82f9bb075ca574ec90651b), [`975fb0d`](https://github.com/mastra-ai/mastra/commit/975fb0dec6235ba9841c42b4a3c7b9d2a0bd20f6), [`975fb0d`](https://github.com/mastra-ai/mastra/commit/975fb0dec6235ba9841c42b4a3c7b9d2a0bd20f6), [`9f69314`](https://github.com/mastra-ai/mastra/commit/9f6931419805733adb7f25061b3fe43b5184373e)]:
  - @mastra/core@1.88.0-alpha.10
  - @mastra/client-js@1.64.0-alpha.10
  - @mastra/platform-workspace@2.0.0-alpha.2
  - @mastra/libsql@1.34.0-alpha.5
  - @mastra/pg@1.40.0-alpha.5

## 0.4.0-alpha.9

### Patch Changes

- Updated dependencies [[`0bb5a7b`](https://github.com/mastra-ai/mastra/commit/0bb5a7bec594f5061c6b94889641145a70da6283), [`775b68c`](https://github.com/mastra-ai/mastra/commit/775b68ced9b9ff7faae9a0699fedb4b629cbe827), [`b591ba5`](https://github.com/mastra-ai/mastra/commit/b591ba5849d950f917fa2bcb8e262b698bc4d86a), [`79e3ba4`](https://github.com/mastra-ai/mastra/commit/79e3ba4e563ae28bade0f2a02d88c4d74660146d), [`007a1b0`](https://github.com/mastra-ai/mastra/commit/007a1b0b07adb339fd56432792bd9d666541ea0f), [`f41b669`](https://github.com/mastra-ai/mastra/commit/f41b6698de2c7a2df2153e469617f2857925e3c2), [`24b3f40`](https://github.com/mastra-ai/mastra/commit/24b3f40a8d4bf6faedcdf76871aa8c3b58055099), [`24b3f40`](https://github.com/mastra-ai/mastra/commit/24b3f40a8d4bf6faedcdf76871aa8c3b58055099), [`55be849`](https://github.com/mastra-ai/mastra/commit/55be8494dd5dbbcc38c192bad4d8bad4434eac2b), [`55be849`](https://github.com/mastra-ai/mastra/commit/55be8494dd5dbbcc38c192bad4d8bad4434eac2b), [`5d154bc`](https://github.com/mastra-ai/mastra/commit/5d154bc6b3b9cc323b2890bcd7bbf76e5de1f145), [`f41b669`](https://github.com/mastra-ai/mastra/commit/f41b6698de2c7a2df2153e469617f2857925e3c2), [`f41b669`](https://github.com/mastra-ai/mastra/commit/f41b6698de2c7a2df2153e469617f2857925e3c2), [`9bab78a`](https://github.com/mastra-ai/mastra/commit/9bab78af4e9766197d4c0d5f6d672e5d2e48e64b), [`8959528`](https://github.com/mastra-ai/mastra/commit/8959528b5c97a7dd9153eab682f7590f3b93d61e), [`3922edf`](https://github.com/mastra-ai/mastra/commit/3922edf1c4ae0747b260180f41fc55af8182fcb4), [`5dea390`](https://github.com/mastra-ai/mastra/commit/5dea39087e5355437e2eee965b23ba2c66463004), [`74ed8ec`](https://github.com/mastra-ai/mastra/commit/74ed8ecec16a589d2adcee19ca7f886e97fc0b8e)]:
  - @mastra/core@1.88.0-alpha.9
  - @mastra/client-js@1.64.0-alpha.9
  - @mastra/pg@1.40.0-alpha.4
  - @mastra/libsql@1.34.0-alpha.4

## 0.4.0-alpha.8

### Patch Changes

- Updated dependencies [[`5897470`](https://github.com/mastra-ai/mastra/commit/589747091082e3c9530e5318e59c27411a314e77), [`51d5e23`](https://github.com/mastra-ai/mastra/commit/51d5e231b62ea9af9e3385d0f641966f5bd9a1b4), [`edd08ee`](https://github.com/mastra-ai/mastra/commit/edd08eec34f54ab1f886f18512828251963ddc27), [`5897470`](https://github.com/mastra-ai/mastra/commit/589747091082e3c9530e5318e59c27411a314e77), [`0d798da`](https://github.com/mastra-ai/mastra/commit/0d798dab62607d73b05819b637d4e8ee01542c94), [`7094b86`](https://github.com/mastra-ai/mastra/commit/7094b86b968072c946e2477f55926f648e364cbc), [`7b6a965`](https://github.com/mastra-ai/mastra/commit/7b6a965d7cb31084f60284df30f331f671a73358), [`7b6a965`](https://github.com/mastra-ai/mastra/commit/7b6a965d7cb31084f60284df30f331f671a73358)]:
  - @mastra/core@1.88.0-alpha.8
  - @mastra/connect@1.6.1-alpha.3
  - @mastra/client-js@1.64.0-alpha.8
  - @mastra/libsql@1.34.0-alpha.3

## 0.4.0-alpha.8

### Patch Changes

- Updated dependencies [[`5897470`](https://github.com/mastra-ai/mastra/commit/589747091082e3c9530e5318e59c27411a314e77), [`51d5e23`](https://github.com/mastra-ai/mastra/commit/51d5e231b62ea9af9e3385d0f641966f5bd9a1b4), [`edd08ee`](https://github.com/mastra-ai/mastra/commit/edd08eec34f54ab1f886f18512828251963ddc27), [`5897470`](https://github.com/mastra-ai/mastra/commit/589747091082e3c9530e5318e59c27411a314e77), [`0d798da`](https://github.com/mastra-ai/mastra/commit/0d798dab62607d73b05819b637d4e8ee01542c94), [`7094b86`](https://github.com/mastra-ai/mastra/commit/7094b86b968072c946e2477f55926f648e364cbc), [`7b6a965`](https://github.com/mastra-ai/mastra/commit/7b6a965d7cb31084f60284df30f331f671a73358), [`7b6a965`](https://github.com/mastra-ai/mastra/commit/7b6a965d7cb31084f60284df30f331f671a73358)]:
  - @mastra/core@1.88.0-alpha.8
  - @mastra/connect@1.6.1-alpha.3
  - @mastra/client-js@1.64.0-alpha.8
  - @mastra/libsql@1.34.0-alpha.3

## 0.4.0-alpha.7

### Patch Changes

- Updated dependencies [[`56ec86b`](https://github.com/mastra-ai/mastra/commit/56ec86b71613ccf3526df9522c60d3d67b626c9b), [`56ec86b`](https://github.com/mastra-ai/mastra/commit/56ec86b71613ccf3526df9522c60d3d67b626c9b), [`2b18d8c`](https://github.com/mastra-ai/mastra/commit/2b18d8c0de765d17daf07dd5094cd3e0936d47e7), [`36c23b4`](https://github.com/mastra-ai/mastra/commit/36c23b49132903f9f0f3f2086070313c56805ebf), [`004a05b`](https://github.com/mastra-ai/mastra/commit/004a05bd90e2db62b760cafd0f87a43648537478), [`ed03b62`](https://github.com/mastra-ai/mastra/commit/ed03b622c9ab2056a80f54c175732c576b8f964c)]:
  - @mastra/core@1.88.0-alpha.7
  - @mastra/platform-workspace@2.0.0-alpha.1
  - @mastra/client-js@1.64.0-alpha.7

## 0.4.0-alpha.6

### Patch Changes

- PlatformKnowledge forwards Core's batched pin reads, `getPagesAtPaths` and `listPinsByTier`, so an agent turn's pinned context costs fewer requests. Against a Knowledge service that doesn't have them yet, the client answers from the single-item operations once and then lets Core read item by item. ([#32065](https://github.com/mastra-ai/mastra/pull/32065))

- Fixed `PlatformMemory.updateThreadMetadata` undoing a thread rename made while it ran. It saved the whole thread it had read, old title included. It now sends only the merged metadata, and returns `null` for a thread deleted after the read. ([#32267](https://github.com/mastra-ai/mastra/pull/32267))

- Updated dependencies [[`d4097b0`](https://github.com/mastra-ai/mastra/commit/d4097b040d8bb78f5b3603d20197c81446b0f431), [`0b3ae46`](https://github.com/mastra-ai/mastra/commit/0b3ae4693c43b8c897bd52cb30627d95adc72aca), [`6933bea`](https://github.com/mastra-ai/mastra/commit/6933beac61e8fcdee63ac951a351cdd2efa06eb1), [`b15906f`](https://github.com/mastra-ai/mastra/commit/b15906f76933bc095c4de110b17084fa775f2efd), [`74b4613`](https://github.com/mastra-ai/mastra/commit/74b461344300f563c5b0201047a958d76afd4d1d), [`467987f`](https://github.com/mastra-ai/mastra/commit/467987fdbbbe0fcba2c11c2621986e488b2b0686), [`6942535`](https://github.com/mastra-ai/mastra/commit/694253537f56f74d7868aa922e35f14400f2fb32), [`9d7b811`](https://github.com/mastra-ai/mastra/commit/9d7b81121c50f1e31598bb1087ba5d0e93d07939), [`a8a7605`](https://github.com/mastra-ai/mastra/commit/a8a7605629639140b39a41dfe0d18ff1b78565fc), [`a8a7605`](https://github.com/mastra-ai/mastra/commit/a8a7605629639140b39a41dfe0d18ff1b78565fc), [`be6e6b1`](https://github.com/mastra-ai/mastra/commit/be6e6b15d826e3d2bc91cdf7f5544210c791216a), [`cc7bf11`](https://github.com/mastra-ai/mastra/commit/cc7bf1116dbfc299d9bc7b0a50c8aba45006dfe3), [`b92c7ed`](https://github.com/mastra-ai/mastra/commit/b92c7ed7633d3ddaa5828063d6fdec97f5796b3e), [`467987f`](https://github.com/mastra-ai/mastra/commit/467987fdbbbe0fcba2c11c2621986e488b2b0686), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`6ac6d1d`](https://github.com/mastra-ai/mastra/commit/6ac6d1d258a0d9a9b21716469b97d4e303e53aa6), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`b2bb835`](https://github.com/mastra-ai/mastra/commit/b2bb8356fef9f2cd053e86e82e5109d0c7e5fcbe), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`0fc8f8c`](https://github.com/mastra-ai/mastra/commit/0fc8f8c5effecf351a20b227e5edfcc02c6e492a), [`3e79b09`](https://github.com/mastra-ai/mastra/commit/3e79b09d6cc30b117386c34480386e04bd23993b), [`c5cc8eb`](https://github.com/mastra-ai/mastra/commit/c5cc8ebe039506a64e9068976c5f66f73fc1e238), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`c5cc8eb`](https://github.com/mastra-ai/mastra/commit/c5cc8ebe039506a64e9068976c5f66f73fc1e238), [`c5cc8eb`](https://github.com/mastra-ai/mastra/commit/c5cc8ebe039506a64e9068976c5f66f73fc1e238), [`c5cc8eb`](https://github.com/mastra-ai/mastra/commit/c5cc8ebe039506a64e9068976c5f66f73fc1e238), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`002f7c2`](https://github.com/mastra-ai/mastra/commit/002f7c27297b57b3f7e6391c82e0c29767f95a5c), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`c5cc8eb`](https://github.com/mastra-ai/mastra/commit/c5cc8ebe039506a64e9068976c5f66f73fc1e238), [`23b38f5`](https://github.com/mastra-ai/mastra/commit/23b38f561f69b6c97c58d72a5eb9df0d52e19408), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`002f7c2`](https://github.com/mastra-ai/mastra/commit/002f7c27297b57b3f7e6391c82e0c29767f95a5c), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`23b38f5`](https://github.com/mastra-ai/mastra/commit/23b38f561f69b6c97c58d72a5eb9df0d52e19408), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`23b38f5`](https://github.com/mastra-ai/mastra/commit/23b38f561f69b6c97c58d72a5eb9df0d52e19408), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`a96a4a2`](https://github.com/mastra-ai/mastra/commit/a96a4a228d2bc7b3c5d793f3807dd7e3d56d9138), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`b685438`](https://github.com/mastra-ai/mastra/commit/b68543805ca431c9d0b1e060f8b020ad70c94fe3), [`a331882`](https://github.com/mastra-ai/mastra/commit/a331882d0e9d61666c0606100c0c6ba750bd99c8), [`0b3ae46`](https://github.com/mastra-ai/mastra/commit/0b3ae4693c43b8c897bd52cb30627d95adc72aca), [`dc37a6b`](https://github.com/mastra-ai/mastra/commit/dc37a6b10471b28f28bdc054c76d9d752d672d67), [`91aac8f`](https://github.com/mastra-ai/mastra/commit/91aac8f1818496b193e2fe295646e0f8596f6e6a), [`23b38f5`](https://github.com/mastra-ai/mastra/commit/23b38f561f69b6c97c58d72a5eb9df0d52e19408), [`54fbace`](https://github.com/mastra-ai/mastra/commit/54fbacebe4cd140ca248eb30822ad21d5da6c832), [`946fc32`](https://github.com/mastra-ai/mastra/commit/946fc32862fa4fbab435085185fe0edd4e8ce733), [`3eaae72`](https://github.com/mastra-ai/mastra/commit/3eaae72c333d65346aa2d4ab309cff12414e0b1c), [`467987f`](https://github.com/mastra-ai/mastra/commit/467987fdbbbe0fcba2c11c2621986e488b2b0686), [`361c853`](https://github.com/mastra-ai/mastra/commit/361c853070915977d69afd4d82c4728184328b65), [`467987f`](https://github.com/mastra-ai/mastra/commit/467987fdbbbe0fcba2c11c2621986e488b2b0686), [`9b230de`](https://github.com/mastra-ai/mastra/commit/9b230de5b75d8b3d4bb86c51be8e0f4f4a391d22), [`d64707e`](https://github.com/mastra-ai/mastra/commit/d64707e11a8fe83734a8588003d86c61e8c58128), [`8ad4f8d`](https://github.com/mastra-ai/mastra/commit/8ad4f8d7d486eb89e70c1abbde95e2ef323e243b), [`d333ff8`](https://github.com/mastra-ai/mastra/commit/d333ff8cf2a0eeb4338dfbc3c4587148db56420c), [`d1c69df`](https://github.com/mastra-ai/mastra/commit/d1c69df1d4227783c13b23dd5cf6ec9980ba9998), [`515b2e4`](https://github.com/mastra-ai/mastra/commit/515b2e421ccdd28605834a252c3349ed4ffbc2d9), [`4d167db`](https://github.com/mastra-ai/mastra/commit/4d167db092d3e6af82991da99f31475202631290), [`d41b19d`](https://github.com/mastra-ai/mastra/commit/d41b19de4d1a357f26e92e406fd4ceb1449b7bf7), [`42c184e`](https://github.com/mastra-ai/mastra/commit/42c184eed72e6f5f5528c0ca4614ec84e368de03)]:
  - @mastra/core@1.88.0-alpha.6
  - @mastra/client-js@1.64.0-alpha.6
  - @mastra/pg@1.40.0-alpha.3
  - @mastra/libsql@1.34.0-alpha.3
  - @mastra/connect@1.6.1-alpha.2

## 0.4.0-alpha.5

### Patch Changes

- Updated dependencies [[`6040967`](https://github.com/mastra-ai/mastra/commit/6040967f04e77ad9614b2dc23c736b70d1751eee), [`5cc43b1`](https://github.com/mastra-ai/mastra/commit/5cc43b155f9f11ed0f6d7b0fcd8a1e026407e9f1), [`a298c10`](https://github.com/mastra-ai/mastra/commit/a298c10755a6ca64f916464e4eee0fcb4b5dd604), [`b2e953f`](https://github.com/mastra-ai/mastra/commit/b2e953fd8be265797eea665a0fd3b247f9a84b15)]:
  - @mastra/core@1.88.0-alpha.5
  - @mastra/client-js@1.64.0-alpha.5

## 0.4.0-alpha.4

### Patch Changes

- Updated dependencies [[`5f831b4`](https://github.com/mastra-ai/mastra/commit/5f831b4b1aebe87d27ac0d50ff64ede41bbde523), [`001e597`](https://github.com/mastra-ai/mastra/commit/001e5979f357e283a14c60902c1c5ea3a2f2825b), [`80d49e3`](https://github.com/mastra-ai/mastra/commit/80d49e35ba424e0fcda8b2299c93f1e271422b4d), [`cdf256f`](https://github.com/mastra-ai/mastra/commit/cdf256f1aa326f354dfe8f958cc191d262bc62f1), [`80d49e3`](https://github.com/mastra-ai/mastra/commit/80d49e35ba424e0fcda8b2299c93f1e271422b4d), [`80d49e3`](https://github.com/mastra-ai/mastra/commit/80d49e35ba424e0fcda8b2299c93f1e271422b4d), [`4a06148`](https://github.com/mastra-ai/mastra/commit/4a06148e13cd469355b9e792a9315e7234892e9d), [`5d27003`](https://github.com/mastra-ai/mastra/commit/5d27003b443b90cc65aae20aa0421fb22575a26e), [`30121c0`](https://github.com/mastra-ai/mastra/commit/30121c09186530b8def105a90d97fa3db5acd2e5), [`6f9e7e8`](https://github.com/mastra-ai/mastra/commit/6f9e7e82408e6c466cae9cc2727f7d7b8a6a3ee8), [`bd11476`](https://github.com/mastra-ai/mastra/commit/bd11476b59b460559b3f200ff65c4a6b22c366ad)]:
  - @mastra/core@1.88.0-alpha.4
  - @mastra/pg@1.40.0-alpha.2
  - @mastra/libsql@1.33.1-alpha.2
  - @mastra/client-js@1.64.0-alpha.4

## 0.4.0-alpha.3

### Patch Changes

- Updated dependencies [[`5cbf370`](https://github.com/mastra-ai/mastra/commit/5cbf3700480bd1198880f6fbccf34338c0a40dfd), [`b8e38b9`](https://github.com/mastra-ai/mastra/commit/b8e38b9de090542c1d2719228fdf805dc3a68581), [`1b9b690`](https://github.com/mastra-ai/mastra/commit/1b9b690ce6f5ee865e3a8d64d35926d6f12049bd), [`ecf73cb`](https://github.com/mastra-ai/mastra/commit/ecf73cb64bc6eb1299c85dc8e4b7d7b353800e97), [`8ce9eb2`](https://github.com/mastra-ai/mastra/commit/8ce9eb2426c3e784f58be0d4c6f4cd7add6bc2bc), [`bc3b457`](https://github.com/mastra-ai/mastra/commit/bc3b457cdffe078952c45e144fa1e39ecd15677f), [`2601469`](https://github.com/mastra-ai/mastra/commit/260146933860e703bf0a4ab43517dff3680144de), [`cb07f65`](https://github.com/mastra-ai/mastra/commit/cb07f65ae58695d3328d7b601a642a871e305223)]:
  - @mastra/core@1.88.0-alpha.3
  - @mastra/client-js@1.64.0-alpha.3
  - @mastra/pg@1.40.0-alpha.1
  - @mastra/libsql@1.33.1-alpha.1

## 0.4.0-alpha.2

### Patch Changes

- Updated dependencies [[`6d12cb4`](https://github.com/mastra-ai/mastra/commit/6d12cb444bfab97a9f45378e784e0a5f2e594154)]:
  - @mastra/core@1.88.0-alpha.2
  - @mastra/client-js@1.64.0-alpha.2

## 0.4.0-alpha.1

### Patch Changes

- Updated dependencies [[`5753939`](https://github.com/mastra-ai/mastra/commit/5753939fa2911a80a35534c6c0d9ed6603517d01), [`0c5e4c3`](https://github.com/mastra-ai/mastra/commit/0c5e4c3b4e12aae32e51ccdd6f03245df690bd22), [`0c5e4c3`](https://github.com/mastra-ai/mastra/commit/0c5e4c3b4e12aae32e51ccdd6f03245df690bd22), [`60d149f`](https://github.com/mastra-ai/mastra/commit/60d149f9f4ecba8a545041d8a61f768344d8377a), [`071e8c9`](https://github.com/mastra-ai/mastra/commit/071e8c96a84c8e13e53aac8ca4ff3c34b21f5d4c), [`4c92aed`](https://github.com/mastra-ai/mastra/commit/4c92aed7accf4797c81d07315243b6fabcfd8ebe), [`de3c4ee`](https://github.com/mastra-ai/mastra/commit/de3c4ee67525e2058db7fd3b1276f3412ef758c9), [`bc01016`](https://github.com/mastra-ai/mastra/commit/bc01016f5a1b343bde2296b085358c55e9f10feb), [`12d05ca`](https://github.com/mastra-ai/mastra/commit/12d05caaa7446beb1ae2ae39dfae24762b4797bc), [`12d05ca`](https://github.com/mastra-ai/mastra/commit/12d05caaa7446beb1ae2ae39dfae24762b4797bc), [`5753939`](https://github.com/mastra-ai/mastra/commit/5753939fa2911a80a35534c6c0d9ed6603517d01)]:
  - @mastra/pg@1.40.0-alpha.0
  - @mastra/core@1.88.0-alpha.1
  - @mastra/libsql@1.33.1-alpha.1
  - @mastra/client-js@1.64.0-alpha.1
  - @mastra/connect@1.6.1-alpha.1

## 0.4.0-alpha.0

### Minor Changes

- Added hosted browsers to `MastraPlatform` and `MastraProject`. `createBrowser()` returns a `PlatformBrowser` for the project, and `browsers` lists, ends, and reports on its browser sessions (CDP and live view URLs, activity, recordings, usage, capabilities). ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  ```ts
  const agent = new Agent({
    id: 'browser-agent',
    name: 'Browser agent',
    model: 'openai/gpt-4o-mini',
    browser: platform.createBrowser({ environmentId: 'env_123' }),
  });

  const sessions = await platform.browsers.list('env_123');
  const { url } = await platform.browsers.liveView(sessions[0].id);
  ```

  `@mastra/platform-workspace` now exports the `PlatformRequestOptions` type.

- Added `project.datasets` to `MastraProject`, for a Platform project's datasets and experiments. It has the same methods as `mastra.datasets`, and its datasets have the same methods as core's `Dataset`, so code written for `mastra.datasets` works with `{ datasets: project.datasets }`. ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  Run experiments from your own code and save them to the project: create an experiment, submit each item's result with its scores, and finalize it. The results show in Studio, and `compareExperiments` puts experiments of one dataset side by side, item by item.

  ```ts
  import { MastraProject } from '@mastra/platform';

  const project = new MastraProject({ accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN });
  const dataset = await project.datasets.get({ id: 'ds_123' });

  const { version } = await dataset.getDetails();
  const { experimentId } = await dataset.createExperiment({ name: 'baseline', version });
  // A version on its own returns every item at that version, as an array.
  const snapshotItems = await dataset.listItems({ version });
  for (const item of Array.isArray(snapshotItems) ? snapshotItems : snapshotItems.items) {
    const output = await answer(item.input);
    await dataset.submitExperimentResult({
      experimentId,
      itemId: item.id,
      output,
      scores: [{ scorerId: 'accuracy', score: output === item.groundTruth ? 1 : 0 }],
      completedAt: new Date(),
    });
  }
  await dataset.finalizeExperiment({ experimentId });

  const { items } = await project.datasets.compareExperiments({ experimentIds: [experimentId, previousExperimentId] });
  ```

  `startExperiment` isn't supported yet. It, and other options the Platform can't honor such as a caller-chosen dataset `id`, throw a `MastraPlatformError` instead of being ignored.

- Added environment management to `MastraPlatform` and `MastraProject`. `project.environments` now gets, updates, deletes and restores environments, sets and removes some of their variables without touching the rest, restarts the deployed server, and reads deploys and their logs. ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  ```ts
  await project.environments.setVars(environmentId, { LOG_LEVEL: 'debug' });
  // Restarting needs a deployed server; an environment that was never deployed refuses it.
  await project.environments.restart(environmentId);

  const [latest] = await project.environments.listDeploys(environmentId);
  console.log(latest.status, await project.environments.deployLogs(environmentId, latest.id));
  ```

- Added Mastra Gateway management to `MastraPlatform` and `MastraProject`. `project.gateway` creates, updates and revokes the project's Gateway API keys, reports what a key with a spend limit has spent, lists the models keys can call, and totals the project's Gateway usage. ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  ```ts
  const { keyId, apiKey } = await project.gateway.createKey({
    label: 'support-backend',
    allowedModels: ['openai/gpt-5-mini'],
    spendLimit: { limitUsd: '50', reset: { every: 1, unit: 'month' } },
  });

  const budget = await project.gateway.keyBudget(keyId); // null without a spend limit
  const byModel = await project.gateway.usage({ from: '2026-11-01', to: '2026-11-30', groupBy: 'model' });
  ```

- Added `sandboxes.exec()` to run a command in a sandbox through the Platform and get its output. No connection to the sandbox is opened from your process. ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  Sandboxes from `createSandbox` and `getSandbox`, and file systems from `getFilesystem`, run on E2B, whatever `SANDBOX_PROVIDER` is set to.

  ```ts
  const result = await platform.sandboxes.exec(sandboxId, 'npm test', { cwd: 'app', timeoutSeconds: 120 });
  console.log(result.exitCode, result.stdout);
  ```

- Added `MastraPlatform`, a client for a Mastra Platform project: create and run managed agents, and reach the project's memory, knowledge, connected accounts, and sandboxes with one project access token. ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  ```ts
  import { MastraPlatform } from '@mastra/platform';

  const platform = new MastraPlatform({ accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN });

  // Once per project, before its first managed agent (or run `mastra agents setup`).
  await platform.setupAgents();

  const agent = await platform.createAgent({
    name: 'Support',
    instructions: 'Answer billing questions.',
    model: 'openai/gpt-5-mini',
  });

  const response = await agent.stream('Where is my invoice?', {
    memory: { thread: 'thread-1', resource: 'user-1' },
  });
  // The reply is saved when the run finishes.
  console.log(await response.text);

  const { messages } = await agent.listMessages('thread-1', { resourceId: 'user-1' });
  ```

  A managed agent is a Mastra `Agent`: register it in `new Mastra({ agents })`, give it to another agent as a sub-agent, or run it as a workflow step. Agents can also be read, listed, updated, and deleted. Each run acts for an end user: pass `memory.resource` or `resourceId`.

  A managed agent also reports what it runs with on the Platform. `listTools()` returns its tools; calling one runs it on the Platform for the end user. `getModel()` returns its model, which runs locally through the Mastra Gateway when `MASTRA_GATEWAY_API_KEY` is set. `getMemory()` returns the Platform Memory its conversations are saved in, or `undefined` when the project's managed agents have no memory. When a managed agent runs as a sub-agent, its conversation is saved once, not again by the supervisor.

  ```ts
  const memory = platform.getMemory({ instanceId: 'mem_123' });
  const knowledge = platform.getKnowledge({ instanceId: 'kn_123' });

  const { connectionId } = await platform.connect.withResource('user-1').createConnectSession('github');

  const sandbox = await platform.createSandbox({ environmentId: 'env_123' });
  const { stdout } = await sandbox.executeCommand('ls', ['-la']);

  const filesystem = await platform.getFilesystem('bucket_123');
  const storage = await platform.getStorage('db_123');
  ```

  Each is the framework type it stands in for (`MastraMemory`, `Knowledge`, `MastraSandbox`, `MastraFilesystem`, `MastraStorage`), and `connect` is `@mastra/connect`'s `ConnectClient`. `getStorage` needs the store for the database's kind installed: `@mastra/libsql`, `@mastra/pg`, or `@mastra/redis`.

  The same client provisions projects for an organization member: create projects and environments, and Memory instances, Knowledge instances, databases, and file systems in them. `getProject(id)` returns a `MastraProject` for one project, so its calls don't take the project ID.

  ```ts
  const platform = new MastraPlatform({ accessToken: process.env.MASTRA_API_TOKEN, organizationId: 'org_123' });
  const { id } = await platform.projects.create({ name: 'Support Desk' });
  const project = platform.getProject(id);
  await project.setupAgents();

  const memory = await project.memoryInstances.create({ name: 'support-memory' });
  await project.memoryInstances.waitUntilReady(memory.id);
  ```

### Patch Changes

- Fixed how `PlatformAgent` runs handle several options: ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  - `(await agent.stream(prompt, { structuredOutput })).object` now resolves to the object instead of `undefined`.
  - A `PlatformAgent` registered in a Mastra server with fine-grained authorization now checks the caller's `agents:execute` permission before the run is sent to the Platform.
  - `requireToolApproval` now throws, instead of being ignored and letting tools run without approval.
  - `onError` is now called when a run fails on the Platform.

- Managed agent runs and tool calls no longer send the signed-in user, their roles or their permissions to Mastra Platform. The server's auth middleware stores these in the request context, and `PlatformAgent` now leaves them out the same way workflow resume does. Your own request-context values still travel. ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

- Fixed several `MastraPlatform` and `MastraProject` edge cases: ([#31656](https://github.com/mastra-ai/mastra/pull/31656))

  - `agent.update()` no longer leaves you unsure whether a change was published. When the update is published but reloading the agent's tools fails, it throws a `MastraPlatformError` holding the published agent, and the new `agent.refreshTools()` retries the reload without publishing again. Overlapping updates keep the newest tools.

    ```ts
    import { MastraPlatformError } from '@mastra/platform';

    try {
      await agent.update({ instructions: 'Answer billing and refund questions.' });
    } catch (error) {
      // The change is published; only reloading its tools failed. Retry that alone.
      if (error instanceof MastraPlatformError && error.body) await agent.refreshTools();
      else throw error;
    }
    ```

  - When `createAgent()` creates the agent but can't read it back, the error now holds the new agent's ID.
  - `getProject(id)` keeps the organization and API URL the client resolved, even if the environment variables change later.
  - `waitUntilReady()` now gives up at its deadline even when a status check hangs.
  - A project's memory client always uses that project's credentials, `getSandbox('')` is refused, and an unsupported `SANDBOX_PROVIDER` value no longer breaks project services.
  - `dataset.listItems({ version, orderBy })` keeps the order asked for, and `datasets.list({ filters: { targetIds: [] } })` filters nothing out, as in core.
  - `gateway.updateKey(keyId, { expectedRevision: '' })` sends the empty revision instead of the current one.
  - `PlatformDataset`'s `startExperiment`, `startExperimentAsync`, and `runExperimentItem` accept the same arguments as `Dataset`'s, so calls type-check before they throw.
  - A managed agent run that fails now rejects with the run's error even when your `onError` throws, and its failure is logged to the agent's logger (as with a local agent) instead of a separate console logger.

- Updated dependencies [[`f713d34`](https://github.com/mastra-ai/mastra/commit/f713d34d466545f48a02ccd58a06f1b72370cefc), [`171274b`](https://github.com/mastra-ai/mastra/commit/171274b4e2386f7d867c2da0a92b96d8097eb2e9), [`0fff81a`](https://github.com/mastra-ai/mastra/commit/0fff81aed7e3f1cd0e3f47f15ceadb96228e73c6), [`603a3b0`](https://github.com/mastra-ai/mastra/commit/603a3b00d8caa41608af68e49c29a7d4d875a6cf), [`a620062`](https://github.com/mastra-ai/mastra/commit/a6200624911d83e0e22ead2bfadc2626aed98db3), [`bc8d1a8`](https://github.com/mastra-ai/mastra/commit/bc8d1a810d6054eb719b38ef4d349be3173b9c63), [`3dcea24`](https://github.com/mastra-ai/mastra/commit/3dcea24ddcef46d029a162cff56e1240034ddd3a), [`a1700eb`](https://github.com/mastra-ai/mastra/commit/a1700ebc5f90ca3697b4410aa6fe16d22760c027), [`68e7991`](https://github.com/mastra-ai/mastra/commit/68e7991988f47f09f7ae2b8c9a21da3db457edc4), [`166a7ce`](https://github.com/mastra-ai/mastra/commit/166a7ce3e9e16e8291ea90cd99631809ab6f5dd2), [`fbbab49`](https://github.com/mastra-ai/mastra/commit/fbbab49cc3bfe466d032b12963253a72d4e98c4d), [`28664c2`](https://github.com/mastra-ai/mastra/commit/28664c2afb7258994a7019a1932abf3c687d708b), [`3355457`](https://github.com/mastra-ai/mastra/commit/335545787a5047201ed1875328b6e7319f78a0e0), [`0692d63`](https://github.com/mastra-ai/mastra/commit/0692d63d818effaa08df8e81d29e1b7541f75e40), [`933841a`](https://github.com/mastra-ai/mastra/commit/933841a9f54ef944090a812d9dd092fc160e2d9a), [`a1700eb`](https://github.com/mastra-ai/mastra/commit/a1700ebc5f90ca3697b4410aa6fe16d22760c027), [`28f90fb`](https://github.com/mastra-ai/mastra/commit/28f90fb52911722620359550e8774fa60b6a6d41), [`933841a`](https://github.com/mastra-ai/mastra/commit/933841a9f54ef944090a812d9dd092fc160e2d9a), [`96ea99e`](https://github.com/mastra-ai/mastra/commit/96ea99eb9004c61f2d4e594bc63c63c80fa3d33a)]:
  - @mastra/core@1.88.0-alpha.0
  - @mastra/platform-workspace@1.15.1-alpha.0
  - @mastra/client-js@1.64.0-alpha.0
  - @mastra/libsql@1.33.1-alpha.0
  - @mastra/connect@1.6.1-alpha.0

## 0.3.0

### Minor Changes

- Changed `PlatformBrowser` to start hosted browsers through your project's workspace on Mastra Platform. It now drives them with the same tools as `AgentBrowser` instead of Stagehand, gives each thread its own browser by default, and ends each browser when its thread or the agent is done. It reads `MASTRA_ENVIRONMENT_ID` alongside the existing platform variables, and errors say when hosted browsers aren't available for the project or the organization has started too many. The `apiUrl` and `cdpUrl` options were removed. ([#31665](https://github.com/mastra-ai/mastra/pull/31665))

- Added `PlatformKnowledge.handleImporterRun(request)`, which runs one of the app's importer classes when Mastra Platform asks for it. Mount it at `POST /_mastra/knowledge-importers/run`: ([#31527](https://github.com/mastra-ai/mastra/pull/31527))

  ```ts
  registerApiRoute('/_mastra/knowledge-importers/run', {
    method: 'POST',
    requiresAuth: false,
    handler: c => knowledge.handleImporterRun(c.req.raw),
  });
  ```

  The request's run token is its only input. The handler claims the run from the Knowledge API, reads each credential from the environment variable Platform names, and runs the import in the background with core's runner, writing pages through the run's session. It answers `202` once the run starts, `401` without a run token, and `404` for another instance's run. It never follows redirects, so the run token only goes to the configured Knowledge API. Needs a `@mastra/core` with the Knowledge importer runner; on an older core it answers `501`.

  An importer never gets the app's own `MASTRA_KNOWLEDGE_ACCESS_TOKEN`, `MASTRA_PLATFORM_ACCESS_TOKEN` or `MASTRA_PLATFORM_SECRET_KEY`, even when Platform names one for a credential. List more names in the new `deniedCredentialEnv` option, e.g. `new PlatformKnowledge({ importers: [HelpSpotImporter], deniedCredentialEnv: ['DATABASE_URL'] })`. A run that asks for a denied variable fails with `credential_missing`, its value is never read, and the app logs a warning naming the variable.

- Added an `importers` option to `PlatformKnowledge` that takes importer classes, e.g. `new PlatformKnowledge({ importers: [HelpSpotImporter] })`, and an `importerClasses` getter that returns them. This is how an app offers its importer classes to Mastra Platform, which can read each class's manifest. Listing the same class twice keeps one copy. If two different classes share an id, the first one is kept, and once the knowledge is registered with `Mastra` a warning goes to the app's logger. ([#31527](https://github.com/mastra-ai/mastra/pull/31527))

  `importers` needs a `@mastra/core` with Knowledge importers; on an older core, passing it throws at startup, and apps that don't pass it are unaffected. The option is typed with `PlatformKnowledgeImporterClass`, the part of core's importer class that `PlatformKnowledge` uses, so this release still installs and typechecks with older cores. It will switch to core's own type in the next major release.

### Patch Changes

- `PlatformMemory.saveMessages` now stores signal rows, keeping their type and metadata, the same way the reference Memory does. It used to drop them without an error, so signals saved outside a run, such as idle-thread signals and run-failure notices, were gone after a reload. Transient signals are still skipped. ([#31905](https://github.com/mastra-ai/mastra/pull/31905))

- Signals read back from hosted Platform Memory keep their `signal` role, `type` and `metadata`, so a reloaded thread renders them the same way they streamed instead of as user messages. ([#31843](https://github.com/mastra-ai/mastra/pull/31843))

- Updated dependencies [[`d2ac0b7`](https://github.com/mastra-ai/mastra/commit/d2ac0b705c184143ae9af79ffad282fbdd90fc6f), [`dd7747f`](https://github.com/mastra-ai/mastra/commit/dd7747f8dc6ff8d832b09d9d36c8888a9de03b9a), [`5802c25`](https://github.com/mastra-ai/mastra/commit/5802c259bfc26cd299618f8643bc3e7583c0a1f9), [`0aec008`](https://github.com/mastra-ai/mastra/commit/0aec008954c873153e6037f1d11b26d1a3156d87), [`bd6e62f`](https://github.com/mastra-ai/mastra/commit/bd6e62fe098784b149d7d04948bc66ca68108d0b), [`b712b6a`](https://github.com/mastra-ai/mastra/commit/b712b6a7cc0d7018ffbfad70712554cadf1079fa), [`4a1c226`](https://github.com/mastra-ai/mastra/commit/4a1c226ac44fc30cba440b4a89d8b53be496723c), [`144991c`](https://github.com/mastra-ai/mastra/commit/144991c6ddf6789723787e638e12151ee26ede60), [`dc78e49`](https://github.com/mastra-ai/mastra/commit/dc78e49845d7e5bfc2aa826b24e9a104f9428c33), [`ca7ab94`](https://github.com/mastra-ai/mastra/commit/ca7ab94843bdb14086704dad149b54d275ed92ca), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`6af07e7`](https://github.com/mastra-ai/mastra/commit/6af07e76acda2c15c9b85675a428baab774d8606), [`bc0dd40`](https://github.com/mastra-ai/mastra/commit/bc0dd406fa41f26352eb1ffbcfb00af359d4a92d), [`08aa711`](https://github.com/mastra-ai/mastra/commit/08aa711441f2bf357760290bef15ba51d59c800e), [`9a6be2d`](https://github.com/mastra-ai/mastra/commit/9a6be2d940906b37b573bbf14fdd6ee7633e4c5e), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`ee2b8af`](https://github.com/mastra-ai/mastra/commit/ee2b8afe4148aef7e3d6ec5fe107d605ea308cc9), [`5b6b459`](https://github.com/mastra-ai/mastra/commit/5b6b459451adc0f5ec275facbd768fd64fb1db75), [`384327e`](https://github.com/mastra-ai/mastra/commit/384327ef510713716a5a4d55421a9bd74943336f), [`d2ed103`](https://github.com/mastra-ai/mastra/commit/d2ed10388e77221980b625c18ab6e545f38506a8), [`7e1eab0`](https://github.com/mastra-ai/mastra/commit/7e1eab088a61f88cd7875bf50118ff3223b5efd7), [`b301361`](https://github.com/mastra-ai/mastra/commit/b30136118c99e19364b284ddf428dfde0db44296), [`54193f0`](https://github.com/mastra-ai/mastra/commit/54193f01eb2ac29739d4efc96356a5da0884ac58), [`1fca5f5`](https://github.com/mastra-ai/mastra/commit/1fca5f5663ba9ebbfac5e404cb10cd8ee551102d), [`116f675`](https://github.com/mastra-ai/mastra/commit/116f6755907feea0c97d78c0b9d22fe0df436823), [`de5b856`](https://github.com/mastra-ai/mastra/commit/de5b85636a38a31ded30a2d39ee4db8fa30e5a42), [`95ac6b8`](https://github.com/mastra-ai/mastra/commit/95ac6b8544b9dc660911f6dae0612c98ffb2d549), [`cff31fd`](https://github.com/mastra-ai/mastra/commit/cff31fd0a5e5075310629facdabcd3e25f69a707), [`a3f4b70`](https://github.com/mastra-ai/mastra/commit/a3f4b7031cb915c4b68eb2c32825998df2cd34b4), [`44e6a17`](https://github.com/mastra-ai/mastra/commit/44e6a1769ed96ad489a5cd2cd9afb22d739be16e), [`e14647c`](https://github.com/mastra-ai/mastra/commit/e14647cc665d255da0800d310f2db1f1913b0385), [`5af764a`](https://github.com/mastra-ai/mastra/commit/5af764a61c49ccb7587ab45afc82e8c65830f419), [`f19b0cf`](https://github.com/mastra-ai/mastra/commit/f19b0cf20c347921358943bb70c14051493088de), [`883b624`](https://github.com/mastra-ai/mastra/commit/883b6242ef60ca94e1f261e5ac3e7843532b700b), [`c2b28d4`](https://github.com/mastra-ai/mastra/commit/c2b28d49a7ba6e0339b694e22607869f75b1dd04), [`a5b8a78`](https://github.com/mastra-ai/mastra/commit/a5b8a782708b1bbb1c5b132a2f8de8c0b0145415), [`4fb02e4`](https://github.com/mastra-ai/mastra/commit/4fb02e4f6205d7ee6f1335279ac09841d2482d13), [`f7bac35`](https://github.com/mastra-ai/mastra/commit/f7bac35ff57636ded41b43f7c73518f0c2672a82), [`06bb991`](https://github.com/mastra-ai/mastra/commit/06bb991846cd9b703ce25713e8f0d4c858b10326), [`d6f54c1`](https://github.com/mastra-ai/mastra/commit/d6f54c1a148edc2d605b3a4c9194d30a85929320), [`b96acde`](https://github.com/mastra-ai/mastra/commit/b96acde59d865c3931331c890fab98e8e0b43227), [`b47a298`](https://github.com/mastra-ai/mastra/commit/b47a2988caa0d906eb344fe35455200687cb99b3), [`a5b8a78`](https://github.com/mastra-ai/mastra/commit/a5b8a782708b1bbb1c5b132a2f8de8c0b0145415), [`a0723ef`](https://github.com/mastra-ai/mastra/commit/a0723efab8c9d3c05b04863fb10e0727a0e9205f), [`a6860f9`](https://github.com/mastra-ai/mastra/commit/a6860f943de6c4d5557b7953a4be8db9785c4b3e), [`4ffffaf`](https://github.com/mastra-ai/mastra/commit/4ffffaf5cac84e06caeb94be4d7f1a545d39bcb2), [`082403c`](https://github.com/mastra-ai/mastra/commit/082403c9f342947e3dedb0e9627730c1e72d4886), [`e62cf98`](https://github.com/mastra-ai/mastra/commit/e62cf98bf665d75db5d6473ab6f899bf30de2d55), [`42faaae`](https://github.com/mastra-ai/mastra/commit/42faaaecd840fc713abb3fbce82ec7162d6c11be), [`5802c25`](https://github.com/mastra-ai/mastra/commit/5802c259bfc26cd299618f8643bc3e7583c0a1f9), [`6208dca`](https://github.com/mastra-ai/mastra/commit/6208dca7b29881679c62c133bc21d9d19e951e43), [`b8ef62f`](https://github.com/mastra-ai/mastra/commit/b8ef62f268642d2a06db335bda92f76ba7d8ce01), [`a414673`](https://github.com/mastra-ai/mastra/commit/a414673fc9f725e40ec24cfc83eb84554ed514a2), [`f5a0e03`](https://github.com/mastra-ai/mastra/commit/f5a0e03b30844c1e84c20007fe8a1df39e477fbb), [`3f626c1`](https://github.com/mastra-ai/mastra/commit/3f626c1a259a229b82231d8319e073c00ca3955b), [`18439ea`](https://github.com/mastra-ai/mastra/commit/18439ea68fd5b009119e80af05cabc5ce5004c2b), [`237add3`](https://github.com/mastra-ai/mastra/commit/237add377a4006b02336800155140ccfb9cd86d3), [`21aee63`](https://github.com/mastra-ai/mastra/commit/21aee631dbb59e843b265706438865928185d500), [`2fa9b3e`](https://github.com/mastra-ai/mastra/commit/2fa9b3e0396ccadc359eb562c32588d7dfad88b4), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`3f5abf5`](https://github.com/mastra-ai/mastra/commit/3f5abf5a32d7eb95af6fa0dfbd48061c746e572c), [`98bc9a1`](https://github.com/mastra-ai/mastra/commit/98bc9a1af6a4975a6d1f4242aa1a692560aa1373), [`375becd`](https://github.com/mastra-ai/mastra/commit/375becd9bb78b006b8e4fd3c3510cc1ae6f2d3ab), [`cfa1aea`](https://github.com/mastra-ai/mastra/commit/cfa1aea7e917c810c21705fa197af7c832d0b951), [`b15af8b`](https://github.com/mastra-ai/mastra/commit/b15af8be275465422d016ebba2882ee5252a69e2), [`fce943e`](https://github.com/mastra-ai/mastra/commit/fce943e09a6762617cd4fa4bd32b48ae62ac6bfe), [`1e5e2b7`](https://github.com/mastra-ai/mastra/commit/1e5e2b7a20649896aaae9d2ed646413018e28a94), [`73b6375`](https://github.com/mastra-ai/mastra/commit/73b6375020f0101aa8d34de03bbb92f693892105), [`67c1571`](https://github.com/mastra-ai/mastra/commit/67c15714862bbc881bb5191a079abc39ec62c45e), [`ab3f19d`](https://github.com/mastra-ai/mastra/commit/ab3f19dad1e65ad176c97e71ffacad5d5b5fd773), [`17cfd26`](https://github.com/mastra-ai/mastra/commit/17cfd2613995be04e9f3ab8a1b91d4d0a26ae800), [`a6dfa7b`](https://github.com/mastra-ai/mastra/commit/a6dfa7b8cde36c40fe54e34d01350c7eeae2d918), [`2c554a7`](https://github.com/mastra-ai/mastra/commit/2c554a705f5f6a08ee53baae6d580b72e130a5ae), [`3a013e6`](https://github.com/mastra-ai/mastra/commit/3a013e6a0945daf521de15a86f00d6377a8534bf), [`04b03dd`](https://github.com/mastra-ai/mastra/commit/04b03dd6a50a60cc900f255485f8993ade206a35), [`2d35c78`](https://github.com/mastra-ai/mastra/commit/2d35c78da97db7d3ce5570882cac441a51f4386a), [`c5a632e`](https://github.com/mastra-ai/mastra/commit/c5a632e892d70f330de4bc2bf5a9054b91186405), [`b7e3238`](https://github.com/mastra-ai/mastra/commit/b7e32387d76c5da7267ec3101b0f8ccf173f4dcf), [`d1344b1`](https://github.com/mastra-ai/mastra/commit/d1344b110806fe450aba5c415dbc9cc7e51b154b), [`ac61438`](https://github.com/mastra-ai/mastra/commit/ac614383ce0820e63cac4d4c8ab86ca61317c9dc), [`ac61438`](https://github.com/mastra-ai/mastra/commit/ac614383ce0820e63cac4d4c8ab86ca61317c9dc), [`4708010`](https://github.com/mastra-ai/mastra/commit/4708010a263c73d266be55791a7ca3ff691b295b), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`b6df61e`](https://github.com/mastra-ai/mastra/commit/b6df61eec51f6352696c7eca45beadf00f794230), [`85caa02`](https://github.com/mastra-ai/mastra/commit/85caa02cf85c9af8cfa6e41ae9bf01d99c32f7c4), [`5efd2d3`](https://github.com/mastra-ai/mastra/commit/5efd2d32d1d1ebe88e6e29332830dbde1068d4eb), [`491d9fc`](https://github.com/mastra-ai/mastra/commit/491d9fc1397ea9b691eb293c7b05f0c47f51a051), [`8e6419a`](https://github.com/mastra-ai/mastra/commit/8e6419a973018b04109374a445c791b8e4feb7ec), [`c48d6c1`](https://github.com/mastra-ai/mastra/commit/c48d6c11aaf39db49716e95b3daa237e1af0a5d9), [`db856a5`](https://github.com/mastra-ai/mastra/commit/db856a5c18b6942c774e11f5c8337c5397e9eb1f), [`0e27198`](https://github.com/mastra-ai/mastra/commit/0e27198791549ae6a4d4e64e24ba8c2b56afde46), [`cff31fd`](https://github.com/mastra-ai/mastra/commit/cff31fd0a5e5075310629facdabcd3e25f69a707), [`c1540b7`](https://github.com/mastra-ai/mastra/commit/c1540b7d19313b109e5b11cac4a4bc1289e63b88), [`ad02b1c`](https://github.com/mastra-ai/mastra/commit/ad02b1c61743b71d32728947a2d7c0ab1700d1b5), [`127897c`](https://github.com/mastra-ai/mastra/commit/127897c8573c62cdedad921b4ad33138b25f181c), [`0a31d4d`](https://github.com/mastra-ai/mastra/commit/0a31d4d07d94ced97d5e06c6e8abc722d50f266a), [`afdf069`](https://github.com/mastra-ai/mastra/commit/afdf069f29d34a2d51b7e458b071c42d23e6b2c4), [`cff31fd`](https://github.com/mastra-ai/mastra/commit/cff31fd0a5e5075310629facdabcd3e25f69a707), [`d890f2d`](https://github.com/mastra-ai/mastra/commit/d890f2dacbb5f62fe809ed165e42278810eb66bd), [`acb4977`](https://github.com/mastra-ai/mastra/commit/acb497763a965d84e2c16304d8a71dd68de1616a), [`da66164`](https://github.com/mastra-ai/mastra/commit/da66164f2827ee6cee59d1691a2c78e58601cf2f), [`3a325bb`](https://github.com/mastra-ai/mastra/commit/3a325bb29be1bf6f64dd06b3c129a64a2b706069), [`9df8504`](https://github.com/mastra-ai/mastra/commit/9df85040c1cd4531ef9917dc27f14ece718b37a7), [`7390633`](https://github.com/mastra-ai/mastra/commit/7390633cdbc9069672715259ca3830faab54df89), [`f41e8cc`](https://github.com/mastra-ai/mastra/commit/f41e8cc42c94c9544b7f89da2d88834a6d91124f), [`c48d6c1`](https://github.com/mastra-ai/mastra/commit/c48d6c11aaf39db49716e95b3daa237e1af0a5d9), [`d340a72`](https://github.com/mastra-ai/mastra/commit/d340a724b6cbcdae259ac64227145e5a6184834a), [`5daedd3`](https://github.com/mastra-ai/mastra/commit/5daedd3a49ed075d6341e0f54fa7cabfd549b6e2), [`33c9cbd`](https://github.com/mastra-ai/mastra/commit/33c9cbd8c26335bd7d08a6dd7aaad80ce602ea6c), [`df86ee5`](https://github.com/mastra-ai/mastra/commit/df86ee5ed1c05315b3173b0d78a0ab6792fb1af9), [`4fd8124`](https://github.com/mastra-ai/mastra/commit/4fd81247acae09d46bdd1498b1d8d99cc8ecbdb1), [`a632bca`](https://github.com/mastra-ai/mastra/commit/a632bca5a5203ab0be8eb663f4ab392f24460224), [`f01e583`](https://github.com/mastra-ai/mastra/commit/f01e583f76a4e28d6fe617d34c5f044d436b6dd4), [`5793d03`](https://github.com/mastra-ai/mastra/commit/5793d03b44a6e59a8a63873ed2a0ddc1b9a20a4d), [`8e41742`](https://github.com/mastra-ai/mastra/commit/8e41742098628f8364ef149c0cc7250c04d0efd0), [`fafdbd6`](https://github.com/mastra-ai/mastra/commit/fafdbd69668cad426aa83895c0b0287d399ddc93), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`d74bfef`](https://github.com/mastra-ai/mastra/commit/d74bfef892a6e3b5eb9f7c455e7f1deb36da6e44), [`178e12f`](https://github.com/mastra-ai/mastra/commit/178e12fbeabbe096418e63a9eab4a1153cc61d89), [`b8abc19`](https://github.com/mastra-ai/mastra/commit/b8abc194aa0929373666fe6e40f681149e493a2a), [`b96acde`](https://github.com/mastra-ai/mastra/commit/b96acde59d865c3931331c890fab98e8e0b43227), [`9de2483`](https://github.com/mastra-ai/mastra/commit/9de24839be8a44477b56c61a9878282781b12c84), [`99068bb`](https://github.com/mastra-ai/mastra/commit/99068bbc5102b78aeb1038f0cb0b1e63054d32e8), [`a76d63d`](https://github.com/mastra-ai/mastra/commit/a76d63d540e22376503f4a5339f22d1bef877fa0), [`cbcf337`](https://github.com/mastra-ai/mastra/commit/cbcf337aabfc0a0f8ea9387d5b06bd893021ff6f), [`9100eb8`](https://github.com/mastra-ai/mastra/commit/9100eb8a78c79046d0001541734fc769254f7119), [`6bc2168`](https://github.com/mastra-ai/mastra/commit/6bc2168c764005fc5bf45a850e29602acdae5d7a), [`9047217`](https://github.com/mastra-ai/mastra/commit/904721797d4576fdd0afaabee7da8fc7e5a72792), [`3f526af`](https://github.com/mastra-ai/mastra/commit/3f526aff4a2d59f1dc4bb778e7181cdedd954ec0), [`ac61438`](https://github.com/mastra-ai/mastra/commit/ac614383ce0820e63cac4d4c8ab86ca61317c9dc), [`cbcf337`](https://github.com/mastra-ai/mastra/commit/cbcf337aabfc0a0f8ea9387d5b06bd893021ff6f), [`b9ffc8f`](https://github.com/mastra-ai/mastra/commit/b9ffc8fc080a0295efa5c0f0769f7046c61a3a4c), [`b5a9b64`](https://github.com/mastra-ai/mastra/commit/b5a9b6439ac4fbdd42a9fa1e0689ea10f58ae5db), [`db856a5`](https://github.com/mastra-ai/mastra/commit/db856a5c18b6942c774e11f5c8337c5397e9eb1f), [`0d5613a`](https://github.com/mastra-ai/mastra/commit/0d5613a29c62d540370a72c485efff4059e151f8), [`ac3296e`](https://github.com/mastra-ai/mastra/commit/ac3296e1c9f5ad80574eb3518323243da29634d4), [`74968b7`](https://github.com/mastra-ai/mastra/commit/74968b7bd46eddfc04288f64bb93de4bc57617a6), [`b39268a`](https://github.com/mastra-ai/mastra/commit/b39268a638ed767afb1acd914b06beffb9debbaf), [`70daf9a`](https://github.com/mastra-ai/mastra/commit/70daf9acfb7e69ed3921eb7d8b0250cce318330f), [`4af262e`](https://github.com/mastra-ai/mastra/commit/4af262e9c0c47e414cfe0cbc9e0c61275a7441bc), [`b5755a5`](https://github.com/mastra-ai/mastra/commit/b5755a5e10386f424c3ec76663ea6a57543c648a), [`f62d4fe`](https://github.com/mastra-ai/mastra/commit/f62d4fea8a8e9e182248e007cf1d5023e2fd0481), [`d060e09`](https://github.com/mastra-ai/mastra/commit/d060e09cb1f457f4528dab752d6725adcf1a2c9a), [`d66b3f1`](https://github.com/mastra-ai/mastra/commit/d66b3f151be25128500d1d1acd1d9701b191b623), [`070f0ff`](https://github.com/mastra-ai/mastra/commit/070f0ff7582b84119f304db014ba3f3d6d937142)]:
  - @mastra/core@1.87.0
  - @mastra/platform-workspace@1.15.0
  - @mastra/agent-browser@0.7.1

## 0.3.0-alpha.7

### Patch Changes

- Updated dependencies [[`dd7747f`](https://github.com/mastra-ai/mastra/commit/dd7747f8dc6ff8d832b09d9d36c8888a9de03b9a), [`bc0dd40`](https://github.com/mastra-ai/mastra/commit/bc0dd406fa41f26352eb1ffbcfb00af359d4a92d), [`ee2b8af`](https://github.com/mastra-ai/mastra/commit/ee2b8afe4148aef7e3d6ec5fe107d605ea308cc9), [`5b6b459`](https://github.com/mastra-ai/mastra/commit/5b6b459451adc0f5ec275facbd768fd64fb1db75), [`b301361`](https://github.com/mastra-ai/mastra/commit/b30136118c99e19364b284ddf428dfde0db44296), [`1fca5f5`](https://github.com/mastra-ai/mastra/commit/1fca5f5663ba9ebbfac5e404cb10cd8ee551102d), [`e14647c`](https://github.com/mastra-ai/mastra/commit/e14647cc665d255da0800d310f2db1f1913b0385), [`06bb991`](https://github.com/mastra-ai/mastra/commit/06bb991846cd9b703ce25713e8f0d4c858b10326), [`a0723ef`](https://github.com/mastra-ai/mastra/commit/a0723efab8c9d3c05b04863fb10e0727a0e9205f), [`a6860f9`](https://github.com/mastra-ai/mastra/commit/a6860f943de6c4d5557b7953a4be8db9785c4b3e), [`4ffffaf`](https://github.com/mastra-ai/mastra/commit/4ffffaf5cac84e06caeb94be4d7f1a545d39bcb2), [`082403c`](https://github.com/mastra-ai/mastra/commit/082403c9f342947e3dedb0e9627730c1e72d4886), [`6208dca`](https://github.com/mastra-ai/mastra/commit/6208dca7b29881679c62c133bc21d9d19e951e43), [`b8ef62f`](https://github.com/mastra-ai/mastra/commit/b8ef62f268642d2a06db335bda92f76ba7d8ce01), [`f5a0e03`](https://github.com/mastra-ai/mastra/commit/f5a0e03b30844c1e84c20007fe8a1df39e477fbb), [`3f626c1`](https://github.com/mastra-ai/mastra/commit/3f626c1a259a229b82231d8319e073c00ca3955b), [`98bc9a1`](https://github.com/mastra-ai/mastra/commit/98bc9a1af6a4975a6d1f4242aa1a692560aa1373), [`3a013e6`](https://github.com/mastra-ai/mastra/commit/3a013e6a0945daf521de15a86f00d6377a8534bf), [`4708010`](https://github.com/mastra-ai/mastra/commit/4708010a263c73d266be55791a7ca3ff691b295b), [`85caa02`](https://github.com/mastra-ai/mastra/commit/85caa02cf85c9af8cfa6e41ae9bf01d99c32f7c4), [`c1540b7`](https://github.com/mastra-ai/mastra/commit/c1540b7d19313b109e5b11cac4a4bc1289e63b88), [`acb4977`](https://github.com/mastra-ai/mastra/commit/acb497763a965d84e2c16304d8a71dd68de1616a), [`9df8504`](https://github.com/mastra-ai/mastra/commit/9df85040c1cd4531ef9917dc27f14ece718b37a7), [`d340a72`](https://github.com/mastra-ai/mastra/commit/d340a724b6cbcdae259ac64227145e5a6184834a), [`a632bca`](https://github.com/mastra-ai/mastra/commit/a632bca5a5203ab0be8eb663f4ab392f24460224), [`b8abc19`](https://github.com/mastra-ai/mastra/commit/b8abc194aa0929373666fe6e40f681149e493a2a), [`b5a9b64`](https://github.com/mastra-ai/mastra/commit/b5a9b6439ac4fbdd42a9fa1e0689ea10f58ae5db)]:
  - @mastra/core@1.87.0-alpha.19
  - @mastra/platform-workspace@1.15.0-alpha.4

## 0.3.0-alpha.6

### Patch Changes

- Updated dependencies [[`883b624`](https://github.com/mastra-ai/mastra/commit/883b6242ef60ca94e1f261e5ac3e7843532b700b), [`1e5e2b7`](https://github.com/mastra-ai/mastra/commit/1e5e2b7a20649896aaae9d2ed646413018e28a94), [`33c9cbd`](https://github.com/mastra-ai/mastra/commit/33c9cbd8c26335bd7d08a6dd7aaad80ce602ea6c), [`fafdbd6`](https://github.com/mastra-ai/mastra/commit/fafdbd69668cad426aa83895c0b0287d399ddc93), [`ac3296e`](https://github.com/mastra-ai/mastra/commit/ac3296e1c9f5ad80574eb3518323243da29634d4), [`070f0ff`](https://github.com/mastra-ai/mastra/commit/070f0ff7582b84119f304db014ba3f3d6d937142)]:
  - @mastra/core@1.87.0-alpha.15
  - @mastra/platform-workspace@1.15.0-alpha.3

## 0.3.0-alpha.5

### Patch Changes

- Updated dependencies [[`e62cf98`](https://github.com/mastra-ai/mastra/commit/e62cf98bf665d75db5d6473ab6f899bf30de2d55), [`8e41742`](https://github.com/mastra-ai/mastra/commit/8e41742098628f8364ef149c0cc7250c04d0efd0)]:
  - @mastra/platform-workspace@1.15.0-alpha.2
  - @mastra/core@1.87.0-alpha.14

## 0.3.0-alpha.4

### Patch Changes

- `PlatformMemory.saveMessages` now stores signal rows, keeping their type and metadata, the same way the reference Memory does. It used to drop them without an error, so signals saved outside a run, such as idle-thread signals and run-failure notices, were gone after a reload. Transient signals are still skipped. ([#31905](https://github.com/mastra-ai/mastra/pull/31905))

- Updated dependencies [[`4a1c226`](https://github.com/mastra-ai/mastra/commit/4a1c226ac44fc30cba440b4a89d8b53be496723c), [`144991c`](https://github.com/mastra-ai/mastra/commit/144991c6ddf6789723787e638e12151ee26ede60), [`d2ed103`](https://github.com/mastra-ai/mastra/commit/d2ed10388e77221980b625c18ab6e545f38506a8), [`cff31fd`](https://github.com/mastra-ai/mastra/commit/cff31fd0a5e5075310629facdabcd3e25f69a707), [`f7bac35`](https://github.com/mastra-ai/mastra/commit/f7bac35ff57636ded41b43f7c73518f0c2672a82), [`42faaae`](https://github.com/mastra-ai/mastra/commit/42faaaecd840fc713abb3fbce82ec7162d6c11be), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`2c554a7`](https://github.com/mastra-ai/mastra/commit/2c554a705f5f6a08ee53baae6d580b72e130a5ae), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`c48d6c1`](https://github.com/mastra-ai/mastra/commit/c48d6c11aaf39db49716e95b3daa237e1af0a5d9), [`cff31fd`](https://github.com/mastra-ai/mastra/commit/cff31fd0a5e5075310629facdabcd3e25f69a707), [`cff31fd`](https://github.com/mastra-ai/mastra/commit/cff31fd0a5e5075310629facdabcd3e25f69a707), [`f41e8cc`](https://github.com/mastra-ai/mastra/commit/f41e8cc42c94c9544b7f89da2d88834a6d91124f), [`c48d6c1`](https://github.com/mastra-ai/mastra/commit/c48d6c11aaf39db49716e95b3daa237e1af0a5d9), [`df86ee5`](https://github.com/mastra-ai/mastra/commit/df86ee5ed1c05315b3173b0d78a0ab6792fb1af9), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`a76d63d`](https://github.com/mastra-ai/mastra/commit/a76d63d540e22376503f4a5339f22d1bef877fa0), [`b9ffc8f`](https://github.com/mastra-ai/mastra/commit/b9ffc8fc080a0295efa5c0f0769f7046c61a3a4c), [`74968b7`](https://github.com/mastra-ai/mastra/commit/74968b7bd46eddfc04288f64bb93de4bc57617a6), [`b39268a`](https://github.com/mastra-ai/mastra/commit/b39268a638ed767afb1acd914b06beffb9debbaf), [`d060e09`](https://github.com/mastra-ai/mastra/commit/d060e09cb1f457f4528dab752d6725adcf1a2c9a)]:
  - @mastra/core@1.87.0-alpha.13

## 0.3.0-alpha.3

### Minor Changes

- Changed `PlatformBrowser` to start hosted browsers through your project's workspace on Mastra Platform. It now drives them with the same tools as `AgentBrowser` instead of Stagehand, gives each thread its own browser by default, and ends each browser when its thread or the agent is done. It reads `MASTRA_ENVIRONMENT_ID` alongside the existing platform variables, and errors say when hosted browsers aren't available for the project or the organization has started too many. The `apiUrl` and `cdpUrl` options were removed. ([#31665](https://github.com/mastra-ai/mastra/pull/31665))

### Patch Changes

- Updated dependencies [[`de5b856`](https://github.com/mastra-ai/mastra/commit/de5b85636a38a31ded30a2d39ee4db8fa30e5a42), [`b96acde`](https://github.com/mastra-ai/mastra/commit/b96acde59d865c3931331c890fab98e8e0b43227), [`b96acde`](https://github.com/mastra-ai/mastra/commit/b96acde59d865c3931331c890fab98e8e0b43227)]:
  - @mastra/core@1.87.0-alpha.9
  - @mastra/platform-workspace@1.15.0-alpha.1
  - @mastra/agent-browser@0.7.1-alpha.0

## 0.3.0-alpha.2

### Patch Changes

- Signals read back from hosted Platform Memory keep their `signal` role, `type` and `metadata`, so a reloaded thread renders them the same way they streamed instead of as user messages. ([#31843](https://github.com/mastra-ai/mastra/pull/31843))

- Updated dependencies [[`ca7ab94`](https://github.com/mastra-ai/mastra/commit/ca7ab94843bdb14086704dad149b54d275ed92ca), [`384327e`](https://github.com/mastra-ai/mastra/commit/384327ef510713716a5a4d55421a9bd74943336f), [`fce943e`](https://github.com/mastra-ai/mastra/commit/fce943e09a6762617cd4fa4bd32b48ae62ac6bfe), [`73b6375`](https://github.com/mastra-ai/mastra/commit/73b6375020f0101aa8d34de03bbb92f693892105), [`7390633`](https://github.com/mastra-ai/mastra/commit/7390633cdbc9069672715259ca3830faab54df89)]:
  - @mastra/core@1.87.0-alpha.8

## 0.3.0-alpha.1

### Minor Changes

- Added `PlatformKnowledge.handleImporterRun(request)`, which runs one of the app's importer classes when Mastra Platform asks for it. Mount it at `POST /_mastra/knowledge-importers/run`: ([#31527](https://github.com/mastra-ai/mastra/pull/31527))

  ```ts
  registerApiRoute('/_mastra/knowledge-importers/run', {
    method: 'POST',
    requiresAuth: false,
    handler: c => knowledge.handleImporterRun(c.req.raw),
  });
  ```

  The request's run token is its only input. The handler claims the run from the Knowledge API, reads each credential from the environment variable Platform names, and runs the import in the background with core's runner, writing pages through the run's session. It answers `202` once the run starts, `401` without a run token, and `404` for another instance's run. It never follows redirects, so the run token only goes to the configured Knowledge API. Needs a `@mastra/core` with the Knowledge importer runner; on an older core it answers `501`.

  An importer never gets the app's own `MASTRA_KNOWLEDGE_ACCESS_TOKEN`, `MASTRA_PLATFORM_ACCESS_TOKEN` or `MASTRA_PLATFORM_SECRET_KEY`, even when Platform names one for a credential. List more names in the new `deniedCredentialEnv` option, e.g. `new PlatformKnowledge({ importers: [HelpSpotImporter], deniedCredentialEnv: ['DATABASE_URL'] })`. A run that asks for a denied variable fails with `credential_missing`, its value is never read, and the app logs a warning naming the variable.

- Added an `importers` option to `PlatformKnowledge` that takes importer classes, e.g. `new PlatformKnowledge({ importers: [HelpSpotImporter] })`, and an `importerClasses` getter that returns them. This is how an app offers its importer classes to Mastra Platform, which can read each class's manifest. Listing the same class twice keeps one copy. If two different classes share an id, the first one is kept, and once the knowledge is registered with `Mastra` a warning goes to the app's logger. ([#31527](https://github.com/mastra-ai/mastra/pull/31527))

  `importers` needs a `@mastra/core` with Knowledge importers; on an older core, passing it throws at startup, and apps that don't pass it are unaffected. The option is typed with `PlatformKnowledgeImporterClass`, the part of core's importer class that `PlatformKnowledge` uses, so this release still installs and typechecks with older cores. It will switch to core's own type in the next major release.

## 0.2.1-alpha.0

### Patch Changes

- Updated dependencies [[`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`f19b0cf`](https://github.com/mastra-ai/mastra/commit/f19b0cf20c347921358943bb70c14051493088de), [`b47a298`](https://github.com/mastra-ai/mastra/commit/b47a2988caa0d906eb344fe35455200687cb99b3), [`18439ea`](https://github.com/mastra-ai/mastra/commit/18439ea68fd5b009119e80af05cabc5ce5004c2b), [`21aee63`](https://github.com/mastra-ai/mastra/commit/21aee631dbb59e843b265706438865928185d500)]:
  - @mastra/core@1.87.0-alpha.1
  - @mastra/platform-workspace@1.14.1-alpha.0

## 0.2.0

### Minor Changes

- PlatformMemory now reports hosted Observational Memory settings and reads the current observation record and past generations through its authenticated client, so Studio's memory status and observations views work for agents using PlatformMemory. Added `getObservationRecords(threadId, { historyLimit })` and `getInstanceConfig()` to `PlatformMemoryClient`. Date range and offset filters on observation history, and reads without a thread id, are not supported by the hosted API yet and return a 400 error. ([#30986](https://github.com/mastra-ai/mastra/pull/30986))

- `accessToken` on `PlatformMemory`, `PlatformKnowledge`, `PlatformSandbox` and `PlatformClient` now also accepts a function. It's called before every request, so long-lived clients can mint a fresh token each time instead of failing once the one they were built with expires. ([#31344](https://github.com/mastra-ai/mastra/pull/31344))

  ```ts
  const memory = new PlatformMemory({ instanceId, accessToken: () => mintProjectToken() });
  ```

### Patch Changes

- Stopped publishing JavaScript source maps (`.js.map` and `.cjs.map` files) and their `//# sourceMappingURL=` comments. They made up more than half of the installed size of some packages and pointed at `src/*.ts` files that are not included in the package. ([#31176](https://github.com/mastra-ai/mastra/pull/31176))

- The memory status, memory config, observational memory and buffer-status routes now read Observational Memory from the agent's memory when the memory runs it (for example PlatformMemory). Thread access checks still apply, and an empty hosted result is returned as empty instead of falling back to local storage. ([#30986](https://github.com/mastra-ai/mastra/pull/30986))

- Remove unreleased hosted working memory API calls, model context injection, and options from Platform Memory while retaining local working memory in OSS Memory. ([#30984](https://github.com/mastra-ai/mastra/pull/30984))

- Hosted Knowledge now rejects too-deep pages and too-large moves with `KnowledgePageDepthError` and `KnowledgeMoveTooLargeError`, the same errors local storage throws, instead of a plain `Error`. A hosted `KnowledgePageKeyConflictError` now carries its `key` and `parentId`, and `KnowledgeMoveTooLargeError` its `pageId` and `pages`, when the service sends them. ([#31007](https://github.com/mastra-ai/mastra/pull/31007))

- Added optional `getObservationalMemoryConfig()` and `getObservationalMemoryRecords()` methods to `MastraMemory`. Memory implementations that run Observational Memory outside the agent (such as hosted memory) can override them so the memory status, config and observational memory routes report their settings and records. Both return `undefined` by default, so existing memory implementations are unaffected. ([#30986](https://github.com/mastra-ai/mastra/pull/30986))

- Stopped publishing TypeScript declaration map files (`.d.ts.map`). They pointed at source files that are not included in the package, so they could not be used after install. Installs are smaller (about 1,050 fewer files and 2 MB less for `@mastra/core`), and go to definition and type checking work exactly as before. ([#31173](https://github.com/mastra-ai/mastra/pull/31173))

- Updated dependencies [[`8bc3a19`](https://github.com/mastra-ai/mastra/commit/8bc3a19a73e6e683a29d8c8cf8ab1f0bf4343a26), [`d250e06`](https://github.com/mastra-ai/mastra/commit/d250e06d7c63b02aa0e5b7c61e1e54e07dcad13b), [`9315b28`](https://github.com/mastra-ai/mastra/commit/9315b2895a617947513be1f96d8964037b505f38), [`004f350`](https://github.com/mastra-ai/mastra/commit/004f35031e7419a16263f8641d43c9cd19275ae0), [`90d9424`](https://github.com/mastra-ai/mastra/commit/90d9424563cf6bf8204b2633da54039dc1d73c3a), [`81ed17c`](https://github.com/mastra-ai/mastra/commit/81ed17ce35e20d03485ca427df44bddab9d9c0cd), [`0b89469`](https://github.com/mastra-ai/mastra/commit/0b89469a5e4061b352b0408d2339966e8e38ffb8), [`432e9be`](https://github.com/mastra-ai/mastra/commit/432e9bee6a30750e092c972a28e2f40027c6d7c5), [`16c6902`](https://github.com/mastra-ai/mastra/commit/16c6902f8b971c4950fea55e13a8038022bde8bb), [`40e2880`](https://github.com/mastra-ai/mastra/commit/40e288024e8f7a1cda436ff37ae94d52cc597b13), [`fac783c`](https://github.com/mastra-ai/mastra/commit/fac783cfa8b3109b21acc970ea2015f826523993), [`a331da2`](https://github.com/mastra-ai/mastra/commit/a331da2b2354aa6fedc01651c39545fb7db82ebc), [`f030844`](https://github.com/mastra-ai/mastra/commit/f03084426faf5d65c78ab391b74c3773ac173b0c), [`7c0c1cd`](https://github.com/mastra-ai/mastra/commit/7c0c1cdc9ed1211b3705554bf205a30ef05b0796), [`8b945c5`](https://github.com/mastra-ai/mastra/commit/8b945c5d5f308d49684e89fd8262ecf37e2d198e), [`9e4a5e8`](https://github.com/mastra-ai/mastra/commit/9e4a5e8bbf3f76f84fa7c1fad8acbab6692c704c), [`8bbaab6`](https://github.com/mastra-ai/mastra/commit/8bbaab64784fac9426f5b2bd0e35f1bd6ae4640a), [`21a82af`](https://github.com/mastra-ai/mastra/commit/21a82af6e1c08daaa3c2700c98ac95a96e66399e), [`19f6a57`](https://github.com/mastra-ai/mastra/commit/19f6a57b3adbacdf104d99197ddf5d4491fe7e0c), [`70947c4`](https://github.com/mastra-ai/mastra/commit/70947c4a6eaf470823a62fdd603e44a47ed000c7), [`1219d8a`](https://github.com/mastra-ai/mastra/commit/1219d8a6b41b8f9fcf6e4bcfac42df71b3650963), [`5da059e`](https://github.com/mastra-ai/mastra/commit/5da059edbb8b9ec2ede0f3e9ca2227f87c650841), [`f35fac5`](https://github.com/mastra-ai/mastra/commit/f35fac5b216214a6fc6407558f94fc2f4cbcc610), [`1ecb70b`](https://github.com/mastra-ai/mastra/commit/1ecb70b19d147189deab144108cd2fcc97b1dec8), [`0458fdc`](https://github.com/mastra-ai/mastra/commit/0458fdc0c19abc0359746247cb55b71dd4afaf6e), [`5972780`](https://github.com/mastra-ai/mastra/commit/59727806f9f8dbbaecb31c38875106f4b93aec12), [`d5546d6`](https://github.com/mastra-ai/mastra/commit/d5546d686498ddb3981f4e1e05c322eba9777e07), [`6b862fb`](https://github.com/mastra-ai/mastra/commit/6b862fbb9513200c8607c35c1d2894ac75d3b6c8), [`62a09d4`](https://github.com/mastra-ai/mastra/commit/62a09d45eb44fcccd544c904b709e161f2289c54), [`40e2880`](https://github.com/mastra-ai/mastra/commit/40e288024e8f7a1cda436ff37ae94d52cc597b13), [`a2ae8a2`](https://github.com/mastra-ai/mastra/commit/a2ae8a26a4928724afc7fccbe4a26e8c75c157b2), [`3b11b67`](https://github.com/mastra-ai/mastra/commit/3b11b677ee2c1755c7a6ab2691cb3ac7269cde84), [`16428c7`](https://github.com/mastra-ai/mastra/commit/16428c7ad01ac22cd76a09a6721566d31202b41b), [`400664e`](https://github.com/mastra-ai/mastra/commit/400664ef60612a6667e7e1017c147fd71310b422), [`b758985`](https://github.com/mastra-ai/mastra/commit/b7589855bc3463bf57e6a79f0945d1bfe3135a0d), [`79a30b6`](https://github.com/mastra-ai/mastra/commit/79a30b6d5c758bf46f0633059eded42bffbeb443), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`3baa66d`](https://github.com/mastra-ai/mastra/commit/3baa66dfc785c222bb727a6da6012a0f28480b4a), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`fa2ea6d`](https://github.com/mastra-ai/mastra/commit/fa2ea6dfb5c13a5f9b4bdc99f332959f7b0f4209), [`4b5c347`](https://github.com/mastra-ai/mastra/commit/4b5c347734329ff434d7cdcb6408c23dfe046540), [`b8af9e3`](https://github.com/mastra-ai/mastra/commit/b8af9e313eb446fadb24454dc18fa19aa08a8cea), [`7388601`](https://github.com/mastra-ai/mastra/commit/73886018497772a47154f67ce512081d8f3e9818), [`bff16da`](https://github.com/mastra-ai/mastra/commit/bff16dab4cea3236a9ef50b53286065d5a8d31cf), [`0280c14`](https://github.com/mastra-ai/mastra/commit/0280c141dae50809cfc7f6bd7e27d1f65432121c), [`c28f67d`](https://github.com/mastra-ai/mastra/commit/c28f67d81eede65d220ff742f2f56804603c6674), [`b4d7976`](https://github.com/mastra-ai/mastra/commit/b4d797646f956cea4d9358fee1ce4fdd9a3ad73d), [`389f3cd`](https://github.com/mastra-ai/mastra/commit/389f3cdf5c8117a674c0ca14363a4f19f4abb769), [`537db2e`](https://github.com/mastra-ai/mastra/commit/537db2eb061006191283d0473a85472b87d201b3), [`827b54a`](https://github.com/mastra-ai/mastra/commit/827b54a6b566665bd283b88920436f59718e054a), [`ad5059e`](https://github.com/mastra-ai/mastra/commit/ad5059e90c201279628a799f1434a8fe35140b55), [`45b8470`](https://github.com/mastra-ai/mastra/commit/45b847050897411092b1c665cdbcbb59e2bec485), [`6795e22`](https://github.com/mastra-ai/mastra/commit/6795e22a64852f6ae67d3d518e18308a27ca8572), [`dc2df74`](https://github.com/mastra-ai/mastra/commit/dc2df747b7274f8b96e132c3b121ec2707d5a895), [`fcf9c18`](https://github.com/mastra-ai/mastra/commit/fcf9c1897ad3eac3ceb66e43b97e60812712866a), [`464299b`](https://github.com/mastra-ai/mastra/commit/464299bcacd7c94203af3345bcbcd1614b207e38), [`0f098fe`](https://github.com/mastra-ai/mastra/commit/0f098fe2425bc467ff9a800c41433efe90c44e58), [`8a0acd5`](https://github.com/mastra-ai/mastra/commit/8a0acd5ab9367a48d100b9c53eeb62362e6ddb72), [`389851e`](https://github.com/mastra-ai/mastra/commit/389851ef0380c222b6223148b8c070a6919b7a8e), [`9c4810b`](https://github.com/mastra-ai/mastra/commit/9c4810b48652bee44663452f136df5e9d9247d40), [`45320c3`](https://github.com/mastra-ai/mastra/commit/45320c334035c969dcef98a91de6ad2a6610c8c0), [`40e2880`](https://github.com/mastra-ai/mastra/commit/40e288024e8f7a1cda436ff37ae94d52cc597b13), [`fe0b7e0`](https://github.com/mastra-ai/mastra/commit/fe0b7e081ca4edee13d330da5b2749086f105154), [`f2c23af`](https://github.com/mastra-ai/mastra/commit/f2c23af7f751a3e195d7bd52bd0377edb5f9072b), [`2f04296`](https://github.com/mastra-ai/mastra/commit/2f04296f9b815fde8395a32ddbabd214fdf2f914), [`692ca19`](https://github.com/mastra-ai/mastra/commit/692ca19a7943d24a8607de8414176a690362f3c8), [`bc2dcc7`](https://github.com/mastra-ai/mastra/commit/bc2dcc78b75b4467d95afaf2b7369c54880d207a), [`50e318b`](https://github.com/mastra-ai/mastra/commit/50e318bd77cc72ac0a148c900bb48b8f0b759b75), [`16c44e8`](https://github.com/mastra-ai/mastra/commit/16c44e81c52768f4a82b6a400971361d84f1deb7), [`b008c95`](https://github.com/mastra-ai/mastra/commit/b008c95fa93c5a73ae08c4f86e99d7bd55bf3e78), [`d1f0a92`](https://github.com/mastra-ai/mastra/commit/d1f0a92ca41e1b725ed296abeb540908d09b5c64), [`4c71c2e`](https://github.com/mastra-ai/mastra/commit/4c71c2e776563852ef2301d674a1b8c70f511039), [`3fe2318`](https://github.com/mastra-ai/mastra/commit/3fe2318cba624a0e48cff0ec5c8503bfa0a4804b), [`8fab5e2`](https://github.com/mastra-ai/mastra/commit/8fab5e2fda43beca4be00e43d4f231cdd87fd7fd), [`679bf03`](https://github.com/mastra-ai/mastra/commit/679bf037e8db50357c183b8655114d3238d92018), [`6507fdc`](https://github.com/mastra-ai/mastra/commit/6507fdc6343363bc33eef8e30e83f50c50fc90ab), [`3fe2318`](https://github.com/mastra-ai/mastra/commit/3fe2318cba624a0e48cff0ec5c8503bfa0a4804b), [`f77bcb1`](https://github.com/mastra-ai/mastra/commit/f77bcb1a5bcdfebda3df4b4adec8e6ac5f5f4e18), [`89fb271`](https://github.com/mastra-ai/mastra/commit/89fb27175fd7036b8600241da8a6d288a7f2bae4), [`4e0b782`](https://github.com/mastra-ai/mastra/commit/4e0b7820880774ed87c151d6575ba13820035773), [`a6a5b78`](https://github.com/mastra-ai/mastra/commit/a6a5b7808581c6e7dc086a165580b23138d5e441), [`4aeb6ce`](https://github.com/mastra-ai/mastra/commit/4aeb6ce414105e45b1c36d174258f9165738ecef), [`8a0acd5`](https://github.com/mastra-ai/mastra/commit/8a0acd5ab9367a48d100b9c53eeb62362e6ddb72), [`0d8280d`](https://github.com/mastra-ai/mastra/commit/0d8280ddd778487b89bd2504ced24e3586e7711f), [`e3ed577`](https://github.com/mastra-ai/mastra/commit/e3ed57715f9668d9da55e7636ebefa10b141ebc4), [`55a2249`](https://github.com/mastra-ai/mastra/commit/55a2249be2f5505e3022856d477628e6ca2fd9a9)]:
  - @mastra/core@1.86.0
  - @mastra/platform-workspace@1.14.0
  - @mastra/stagehand@0.4.1

## 0.2.0-alpha.4

### Minor Changes

- `accessToken` on `PlatformMemory`, `PlatformKnowledge`, `PlatformSandbox` and `PlatformClient` now also accepts a function. It's called before every request, so long-lived clients can mint a fresh token each time instead of failing once the one they were built with expires. ([#31344](https://github.com/mastra-ai/mastra/pull/31344))

  ```ts
  const memory = new PlatformMemory({ instanceId, accessToken: () => mintProjectToken() });
  ```

### Patch Changes

- Updated dependencies [[`0b89469`](https://github.com/mastra-ai/mastra/commit/0b89469a5e4061b352b0408d2339966e8e38ffb8), [`fac783c`](https://github.com/mastra-ai/mastra/commit/fac783cfa8b3109b21acc970ea2015f826523993), [`a331da2`](https://github.com/mastra-ai/mastra/commit/a331da2b2354aa6fedc01651c39545fb7db82ebc), [`70947c4`](https://github.com/mastra-ai/mastra/commit/70947c4a6eaf470823a62fdd603e44a47ed000c7), [`5da059e`](https://github.com/mastra-ai/mastra/commit/5da059edbb8b9ec2ede0f3e9ca2227f87c650841), [`1ecb70b`](https://github.com/mastra-ai/mastra/commit/1ecb70b19d147189deab144108cd2fcc97b1dec8), [`6b862fb`](https://github.com/mastra-ai/mastra/commit/6b862fbb9513200c8607c35c1d2894ac75d3b6c8), [`a2ae8a2`](https://github.com/mastra-ai/mastra/commit/a2ae8a26a4928724afc7fccbe4a26e8c75c157b2), [`b758985`](https://github.com/mastra-ai/mastra/commit/b7589855bc3463bf57e6a79f0945d1bfe3135a0d), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`bff16da`](https://github.com/mastra-ai/mastra/commit/bff16dab4cea3236a9ef50b53286065d5a8d31cf), [`b4d7976`](https://github.com/mastra-ai/mastra/commit/b4d797646f956cea4d9358fee1ce4fdd9a3ad73d), [`389f3cd`](https://github.com/mastra-ai/mastra/commit/389f3cdf5c8117a674c0ca14363a4f19f4abb769), [`537db2e`](https://github.com/mastra-ai/mastra/commit/537db2eb061006191283d0473a85472b87d201b3), [`827b54a`](https://github.com/mastra-ai/mastra/commit/827b54a6b566665bd283b88920436f59718e054a), [`dc2df74`](https://github.com/mastra-ai/mastra/commit/dc2df747b7274f8b96e132c3b121ec2707d5a895), [`fcf9c18`](https://github.com/mastra-ai/mastra/commit/fcf9c1897ad3eac3ceb66e43b97e60812712866a), [`464299b`](https://github.com/mastra-ai/mastra/commit/464299bcacd7c94203af3345bcbcd1614b207e38), [`fe0b7e0`](https://github.com/mastra-ai/mastra/commit/fe0b7e081ca4edee13d330da5b2749086f105154), [`16c44e8`](https://github.com/mastra-ai/mastra/commit/16c44e81c52768f4a82b6a400971361d84f1deb7)]:
  - @mastra/core@1.86.0-alpha.9
  - @mastra/platform-workspace@1.14.0-alpha.1

## 0.2.0-alpha.3

### Patch Changes

- Stopped publishing JavaScript source maps (`.js.map` and `.cjs.map` files) and their `//# sourceMappingURL=` comments. They made up more than half of the installed size of some packages and pointed at `src/*.ts` files that are not included in the package. ([#31176](https://github.com/mastra-ai/mastra/pull/31176))

- Stopped publishing TypeScript declaration map files (`.d.ts.map`). They pointed at source files that are not included in the package, so they could not be used after install. Installs are smaller (about 1,050 fewer files and 2 MB less for `@mastra/core`), and go to definition and type checking work exactly as before. ([#31173](https://github.com/mastra-ai/mastra/pull/31173))

- Updated dependencies [[`16c6902`](https://github.com/mastra-ai/mastra/commit/16c6902f8b971c4950fea55e13a8038022bde8bb), [`8bbaab6`](https://github.com/mastra-ai/mastra/commit/8bbaab64784fac9426f5b2bd0e35f1bd6ae4640a), [`5972780`](https://github.com/mastra-ai/mastra/commit/59727806f9f8dbbaecb31c38875106f4b93aec12), [`d5546d6`](https://github.com/mastra-ai/mastra/commit/d5546d686498ddb3981f4e1e05c322eba9777e07), [`3b11b67`](https://github.com/mastra-ai/mastra/commit/3b11b677ee2c1755c7a6ab2691cb3ac7269cde84), [`16428c7`](https://github.com/mastra-ai/mastra/commit/16428c7ad01ac22cd76a09a6721566d31202b41b), [`7388601`](https://github.com/mastra-ai/mastra/commit/73886018497772a47154f67ce512081d8f3e9818), [`45320c3`](https://github.com/mastra-ai/mastra/commit/45320c334035c969dcef98a91de6ad2a6610c8c0), [`3fe2318`](https://github.com/mastra-ai/mastra/commit/3fe2318cba624a0e48cff0ec5c8503bfa0a4804b), [`8fab5e2`](https://github.com/mastra-ai/mastra/commit/8fab5e2fda43beca4be00e43d4f231cdd87fd7fd), [`3fe2318`](https://github.com/mastra-ai/mastra/commit/3fe2318cba624a0e48cff0ec5c8503bfa0a4804b), [`89fb271`](https://github.com/mastra-ai/mastra/commit/89fb27175fd7036b8600241da8a6d288a7f2bae4), [`4aeb6ce`](https://github.com/mastra-ai/mastra/commit/4aeb6ce414105e45b1c36d174258f9165738ecef), [`e3ed577`](https://github.com/mastra-ai/mastra/commit/e3ed57715f9668d9da55e7636ebefa10b141ebc4), [`55a2249`](https://github.com/mastra-ai/mastra/commit/55a2249be2f5505e3022856d477628e6ca2fd9a9)]:
  - @mastra/core@1.86.0-alpha.6
  - @mastra/platform-workspace@1.13.2-alpha.0
  - @mastra/stagehand@0.4.1-alpha.0

## 0.2.0-alpha.2

### Patch Changes

- Hosted Knowledge now rejects too-deep pages and too-large moves with `KnowledgePageDepthError` and `KnowledgeMoveTooLargeError`, the same errors local storage throws, instead of a plain `Error`. A hosted `KnowledgePageKeyConflictError` now carries its `key` and `parentId`, and `KnowledgeMoveTooLargeError` its `pageId` and `pages`, when the service sends them. ([#31007](https://github.com/mastra-ai/mastra/pull/31007))

- Updated dependencies [[`3baa66d`](https://github.com/mastra-ai/mastra/commit/3baa66dfc785c222bb727a6da6012a0f28480b4a), [`d1f0a92`](https://github.com/mastra-ai/mastra/commit/d1f0a92ca41e1b725ed296abeb540908d09b5c64), [`4c71c2e`](https://github.com/mastra-ai/mastra/commit/4c71c2e776563852ef2301d674a1b8c70f511039)]:
  - @mastra/core@1.86.0-alpha.2

## 0.2.0-alpha.1

### Minor Changes

- PlatformMemory now reports hosted Observational Memory settings and reads the current observation record and past generations through its authenticated client, so Studio's memory status and observations views work for agents using PlatformMemory. Added `getObservationRecords(threadId, { historyLimit })` and `getInstanceConfig()` to `PlatformMemoryClient`. Date range and offset filters on observation history, and reads without a thread id, are not supported by the hosted API yet and return a 400 error. ([#30986](https://github.com/mastra-ai/mastra/pull/30986))

### Patch Changes

- The memory status, memory config, observational memory and buffer-status routes now read Observational Memory from the agent's memory when the memory runs it (for example PlatformMemory). Thread access checks still apply, and an empty hosted result is returned as empty instead of falling back to local storage. ([#30986](https://github.com/mastra-ai/mastra/pull/30986))

- Added optional `getObservationalMemoryConfig()` and `getObservationalMemoryRecords()` methods to `MastraMemory`. Memory implementations that run Observational Memory outside the agent (such as hosted memory) can override them so the memory status, config and observational memory routes report their settings and records. Both return `undefined` by default, so existing memory implementations are unaffected. ([#30986](https://github.com/mastra-ai/mastra/pull/30986))

- Updated dependencies [[`40e2880`](https://github.com/mastra-ai/mastra/commit/40e288024e8f7a1cda436ff37ae94d52cc597b13), [`40e2880`](https://github.com/mastra-ai/mastra/commit/40e288024e8f7a1cda436ff37ae94d52cc597b13), [`40e2880`](https://github.com/mastra-ai/mastra/commit/40e288024e8f7a1cda436ff37ae94d52cc597b13)]:
  - @mastra/core@1.86.0-alpha.1

## 0.1.2-alpha.0

### Patch Changes

- Remove unreleased hosted working memory API calls, model context injection, and options from Platform Memory while retaining local working memory in OSS Memory. ([#30984](https://github.com/mastra-ai/mastra/pull/30984))

- Updated dependencies [[`d250e06`](https://github.com/mastra-ai/mastra/commit/d250e06d7c63b02aa0e5b7c61e1e54e07dcad13b), [`9315b28`](https://github.com/mastra-ai/mastra/commit/9315b2895a617947513be1f96d8964037b505f38), [`7c0c1cd`](https://github.com/mastra-ai/mastra/commit/7c0c1cdc9ed1211b3705554bf205a30ef05b0796), [`21a82af`](https://github.com/mastra-ai/mastra/commit/21a82af6e1c08daaa3c2700c98ac95a96e66399e), [`0458fdc`](https://github.com/mastra-ai/mastra/commit/0458fdc0c19abc0359746247cb55b71dd4afaf6e), [`4b5c347`](https://github.com/mastra-ai/mastra/commit/4b5c347734329ff434d7cdcb6408c23dfe046540), [`b8af9e3`](https://github.com/mastra-ai/mastra/commit/b8af9e313eb446fadb24454dc18fa19aa08a8cea), [`0280c14`](https://github.com/mastra-ai/mastra/commit/0280c141dae50809cfc7f6bd7e27d1f65432121c), [`ad5059e`](https://github.com/mastra-ai/mastra/commit/ad5059e90c201279628a799f1434a8fe35140b55), [`45b8470`](https://github.com/mastra-ai/mastra/commit/45b847050897411092b1c665cdbcbb59e2bec485), [`0f098fe`](https://github.com/mastra-ai/mastra/commit/0f098fe2425bc467ff9a800c41433efe90c44e58), [`8a0acd5`](https://github.com/mastra-ai/mastra/commit/8a0acd5ab9367a48d100b9c53eeb62362e6ddb72), [`389851e`](https://github.com/mastra-ai/mastra/commit/389851ef0380c222b6223148b8c070a6919b7a8e), [`9c4810b`](https://github.com/mastra-ai/mastra/commit/9c4810b48652bee44663452f136df5e9d9247d40), [`2f04296`](https://github.com/mastra-ai/mastra/commit/2f04296f9b815fde8395a32ddbabd214fdf2f914), [`4e0b782`](https://github.com/mastra-ai/mastra/commit/4e0b7820880774ed87c151d6575ba13820035773), [`a6a5b78`](https://github.com/mastra-ai/mastra/commit/a6a5b7808581c6e7dc086a165580b23138d5e441), [`8a0acd5`](https://github.com/mastra-ai/mastra/commit/8a0acd5ab9367a48d100b9c53eeb62362e6ddb72)]:
  - @mastra/core@1.85.1-alpha.0

## 0.1.1

### Patch Changes

- `PlatformKnowledge` now reads `MASTRA_KNOWLEDGE_ACCESS_TOKEN` when it is set, ahead of `MASTRA_PLATFORM_ACCESS_TOKEN` and `MASTRA_PLATFORM_SECRET_KEY`. An explicit `accessToken` option still wins. An empty `MASTRA_KNOWLEDGE_ACCESS_TOKEN` is ignored. This is a Knowledge-only credential, so an app can authenticate to Knowledge without the general Platform token. ([#30765](https://github.com/mastra-ai/mastra/pull/30765))

  Set the credential and instance ID in your environment:

  ```sh
  export MASTRA_KNOWLEDGE_ACCESS_TOKEN='your-knowledge-token'
  export MASTRA_KNOWLEDGE_INSTANCE_ID='your-knowledge-instance-id'
  ```

  ```ts
  import { PlatformKnowledge } from '@mastra/platform';

  const knowledge = new PlatformKnowledge();
  ```

- `PlatformKnowledge` now registers under the stable id `platform-knowledge-<instanceId>` (was random per boot), so two instances with different instance IDs still register side by side, and a missing instance ID now fails at construction with its own error naming `MASTRA_KNOWLEDGE_INSTANCE_ID`. ([#30757](https://github.com/mastra-ai/mastra/pull/30757))

- Updated dependencies [[`10484e3`](https://github.com/mastra-ai/mastra/commit/10484e3b5544f0a160bc28446e4584be1a32c8e5), [`0410aad`](https://github.com/mastra-ai/mastra/commit/0410aadf076536e3318b06b9ee493d70c3ef271f), [`a094a96`](https://github.com/mastra-ai/mastra/commit/a094a964cca2477f6fdaea8e4224666990331c14), [`998939a`](https://github.com/mastra-ai/mastra/commit/998939acc06a9d10f0c0aba21a36d3d21c8a08a3), [`7dd73e5`](https://github.com/mastra-ai/mastra/commit/7dd73e52417f6f438a37d24bdad6e6a2493d76b2), [`9b7df85`](https://github.com/mastra-ai/mastra/commit/9b7df85172170dd1f92bbb1343ae375d464334af), [`732a6a9`](https://github.com/mastra-ai/mastra/commit/732a6a9a831ca0a523188458c927d60068651119), [`ac63b9c`](https://github.com/mastra-ai/mastra/commit/ac63b9cc80f26f1d09901d9626a476555e294963), [`08faca4`](https://github.com/mastra-ai/mastra/commit/08faca458e39ab0b87e8597f75b6f1a7979a8599), [`3724a2e`](https://github.com/mastra-ai/mastra/commit/3724a2eb71acd0832938dcf25f428fa34237503c), [`b9d38c7`](https://github.com/mastra-ai/mastra/commit/b9d38c73982210c6564ee8a33d992a238e29a20b), [`192bb52`](https://github.com/mastra-ai/mastra/commit/192bb5225e53032dc1bd1e3ff861526861a62586), [`ab2295f`](https://github.com/mastra-ai/mastra/commit/ab2295fc158d6c107eb8459c648ad7293ba2af8e), [`e8a81e0`](https://github.com/mastra-ai/mastra/commit/e8a81e0919d9d8f75f85909178c637c708edc1d5), [`5564da0`](https://github.com/mastra-ai/mastra/commit/5564da07d1f09c551a7a0c3749dd8ad7281be2d1), [`00e2a36`](https://github.com/mastra-ai/mastra/commit/00e2a36a63153763efef33dee69753be5cdc85f0)]:
  - @mastra/core@1.85.0

## 0.1.1-alpha.1

### Patch Changes

- `PlatformKnowledge` now registers under the stable id `platform-knowledge-<instanceId>` (was random per boot), so two instances with different instance IDs still register side by side, and a missing instance ID now fails at construction with its own error naming `MASTRA_KNOWLEDGE_INSTANCE_ID`. ([#30757](https://github.com/mastra-ai/mastra/pull/30757))

- Updated dependencies [[`e8a81e0`](https://github.com/mastra-ai/mastra/commit/e8a81e0919d9d8f75f85909178c637c708edc1d5)]:
  - @mastra/core@1.85.0-alpha.2

## 0.1.1-alpha.0

### Patch Changes

- `PlatformKnowledge` now reads `MASTRA_KNOWLEDGE_ACCESS_TOKEN` when it is set, ahead of `MASTRA_PLATFORM_ACCESS_TOKEN` and `MASTRA_PLATFORM_SECRET_KEY`. An explicit `accessToken` option still wins, and an empty value is ignored. This is a Knowledge-only credential, so an app can authenticate to Knowledge without the general Platform token. ([#30765](https://github.com/mastra-ai/mastra/pull/30765))

- Updated dependencies [[`9b7df85`](https://github.com/mastra-ai/mastra/commit/9b7df85172170dd1f92bbb1343ae375d464334af), [`732a6a9`](https://github.com/mastra-ai/mastra/commit/732a6a9a831ca0a523188458c927d60068651119), [`ab2295f`](https://github.com/mastra-ai/mastra/commit/ab2295fc158d6c107eb8459c648ad7293ba2af8e)]:
  - @mastra/core@1.85.0-alpha.1

## 0.1.0

### Minor Changes

- Added `PlatformBrowser`, a Stagehand browser backed by a Mastra Platform browser session. By default it provisions a session with `POST /v1/browsers/sessions` on the Platform and connects to the returned CDP URL; pass `cdpUrl` to connect to a session you already provisioned, with no token or API call. The access token falls back to `MASTRA_PLATFORM_ACCESS_TOKEN` / `MASTRA_PLATFORM_SECRET_KEY`, the project to `MASTRA_PROJECT_ID`, and the API URL to `MASTRA_BROWSER_API_URL`. `@mastra/platform` now depends on `@mastra/stagehand` at runtime. ([#29428](https://github.com/mastra-ai/mastra/pull/29428))

  ```ts
  import { PlatformBrowser } from '@mastra/platform';

  const agent = new Agent({ name: 'browser-agent', model, browser: new PlatformBrowser() });
  ```

- Added `@mastra/platform`: hosted Mastra Platform Memory and Knowledge clients, with Platform Sandbox and Filesystem re-exported from `@mastra/platform-workspace`. `PlatformMemory` is a drop-in `memory` for `Agent` that loads observations and recent messages from a Platform Memory instance and saves each turn back; observation and reflection run on the Platform. `PlatformMemoryClient` exposes the same API directly. Credentials fall back to `MASTRA_PLATFORM_ACCESS_TOKEN` / `MASTRA_PLATFORM_SECRET_KEY`. `PlatformMemory` uses `MASTRA_MEMORY_INSTANCE_ID`; `PlatformKnowledge` uses `MASTRA_KNOWLEDGE_INSTANCE_ID`. `PlatformKnowledge` takes every scope declaration and access rule from its instance, Memory's and Platform importers' included, and has no `scopes` option. Agents read imported pages when their runs hold the scope an importer's rule grants (for now `imports:all`). ([#29428](https://github.com/mastra-ai/mastra/pull/29428))

  ```ts
  import { PlatformMemory, PlatformKnowledge, PlatformSandbox, PlatformFilesystem } from '@mastra/platform';

  const agent = new Agent({ name: 'assistant', model, memory: new PlatformMemory() });
  ```

### Patch Changes

- `PlatformKnowledge` now supports listing pins: `knowledge_pin` with `kind: 'list'` pins a page's listing on hosted Knowledge instead of refusing it as an old storage adapter. ([#29428](https://github.com/mastra-ai/mastra/pull/29428))

- `PlatformMemory` fixes for read-only runs and working memory: ([#29428](https://github.com/mastra-ai/mastra/pull/29428))

  - A read-only run (`memory: { options: { readOnly: true } }`) now sees the thread's observations and unobserved messages, read through the Memory instance's read-only context route. Before, it got no stored context at all. It still saves nothing and starts no observation.
  - The `workingMemory` option now delivers what it says: `readonly` and `tool` add the resource's stored working memory to each run's prompt, read fresh each run; `tool` also tells the agent to update it with `updateWorkingMemory`; `off` leaves it out. Before, stored working memory never reached the prompt in any mode.

- Updated dependencies [[`7277766`](https://github.com/mastra-ai/mastra/commit/7277766d6c967c475675d58ff2d0e5c6d7be7c84), [`5053f97`](https://github.com/mastra-ai/mastra/commit/5053f97664afec569f908f266e04865cbae51868), [`88b4a97`](https://github.com/mastra-ai/mastra/commit/88b4a970426f48731a153e46ed228d0301da32a1), [`33eaa29`](https://github.com/mastra-ai/mastra/commit/33eaa293e28aa8cd86ad68e1eaf44b4929be818d), [`1bac054`](https://github.com/mastra-ai/mastra/commit/1bac054f7a9089d112f2b4732caef0fe9801df71), [`f51098e`](https://github.com/mastra-ai/mastra/commit/f51098e60cbb47a9eac5e458d6d85cd4ef162926), [`51c340a`](https://github.com/mastra-ai/mastra/commit/51c340a7824530b348e157cb6f71094522e2b5c2), [`2788a6d`](https://github.com/mastra-ai/mastra/commit/2788a6d959ec16c454d1ac6564d546f47be8f1eb), [`8ce66cf`](https://github.com/mastra-ai/mastra/commit/8ce66cf4a19e23d5bd73cd861465d89bd0ee8065), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`51c340a`](https://github.com/mastra-ai/mastra/commit/51c340a7824530b348e157cb6f71094522e2b5c2), [`88f94f2`](https://github.com/mastra-ai/mastra/commit/88f94f237acc406efb774367f5ba7bdeaac8e88d), [`7517474`](https://github.com/mastra-ai/mastra/commit/7517474b395a44ca6b7573a16d307ca7964ab3a8), [`bf60feb`](https://github.com/mastra-ai/mastra/commit/bf60feb162e5a4482a7c6767d14a17f9dce212a8), [`7fd6830`](https://github.com/mastra-ai/mastra/commit/7fd6830a26ac38060fa02675b2daef82f2c0ef2e), [`99ec3bd`](https://github.com/mastra-ai/mastra/commit/99ec3bd582a79d85d4c0c09b50ed9ed0830c79d5), [`70f3eba`](https://github.com/mastra-ai/mastra/commit/70f3eba5ecb9870d21582455fb55137663766d50), [`7518c05`](https://github.com/mastra-ai/mastra/commit/7518c05d6f24d37ccebed2a0667e6fe189c3c368), [`b07dd23`](https://github.com/mastra-ai/mastra/commit/b07dd2371304f688a117c441501130853293a14f), [`175b4b5`](https://github.com/mastra-ai/mastra/commit/175b4b5194bd74d82a79c2567aec44ef0cfafa80), [`0eb407e`](https://github.com/mastra-ai/mastra/commit/0eb407ebcce9d87e96cb399df5a3afb265fc2806), [`5266060`](https://github.com/mastra-ai/mastra/commit/5266060ccd0766a14b94109dc4bc9c3d29a1b8f5), [`33fba78`](https://github.com/mastra-ai/mastra/commit/33fba789314c27a9c610095e75f3131ca92831c9), [`cb5f3a5`](https://github.com/mastra-ai/mastra/commit/cb5f3a5c7964e9304c9b2a9141ab971158fe16d4), [`984a8cf`](https://github.com/mastra-ai/mastra/commit/984a8cfd7bc751c3cd4421fb6516482fa863174b), [`8ac8822`](https://github.com/mastra-ai/mastra/commit/8ac88228d67a5b3987084adeb40364a333347c97), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`189c5dd`](https://github.com/mastra-ai/mastra/commit/189c5ddc674843e4fa67ad8bf03c2c1b9ae7b658), [`9abbec6`](https://github.com/mastra-ai/mastra/commit/9abbec671ccf0826550241d1f1c2d7ff89e5b95b), [`6d14d0e`](https://github.com/mastra-ai/mastra/commit/6d14d0edc4fb03e800d8d86e7e7fa00bf3943b56), [`d929736`](https://github.com/mastra-ai/mastra/commit/d9297364354b6a9c5dc0b870c2cea1e305f5faa1), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`e110fa6`](https://github.com/mastra-ai/mastra/commit/e110fa681a156277eed427ecea7a7bf488b02d37), [`7b9130f`](https://github.com/mastra-ai/mastra/commit/7b9130f50ec0d68daae4ef11bbfaf2d3bc9454ed), [`600cb85`](https://github.com/mastra-ai/mastra/commit/600cb853294e2c06f9e6bfd1da8b06de413e48d2), [`0278a5c`](https://github.com/mastra-ai/mastra/commit/0278a5ce834fad3cced73cfd19336a34d1bc8f10), [`d5f3546`](https://github.com/mastra-ai/mastra/commit/d5f35468273369ae7d4699d856f5db69e871c8db), [`bbc22ce`](https://github.com/mastra-ai/mastra/commit/bbc22ce1036a18c3d235a556883844b81fe2fecc), [`d5b0012`](https://github.com/mastra-ai/mastra/commit/d5b00123c6098104eda0eb8d39ef0e139a0fe3e3), [`037b9b7`](https://github.com/mastra-ai/mastra/commit/037b9b75a89388b5ecd7ca72799d29107180f211), [`a86a47c`](https://github.com/mastra-ai/mastra/commit/a86a47c7ef92aa3a48b6663336235a43b7535aaa), [`951a18b`](https://github.com/mastra-ai/mastra/commit/951a18b08571b87eae318bcd0f5970b8e70ca3c8), [`d0a2fa4`](https://github.com/mastra-ai/mastra/commit/d0a2fa4e34473a05a582af70270173747c93a938), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`8559e74`](https://github.com/mastra-ai/mastra/commit/8559e74767d2baf74e29f408e5dfa41a0d1007b0), [`7b646a0`](https://github.com/mastra-ai/mastra/commit/7b646a07a8da8aa84ca2a0a4564369c9d2462af5), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`f4458ee`](https://github.com/mastra-ai/mastra/commit/f4458eea7f221a5b741a4846bba9b95139a8aef8), [`a3b4ef9`](https://github.com/mastra-ai/mastra/commit/a3b4ef9ecda76f961cb9992a2c8787d37d8ce1b3), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`c8a35ac`](https://github.com/mastra-ai/mastra/commit/c8a35ac6243eaef8ef1d9e589a7b75bf44904d8b), [`547600d`](https://github.com/mastra-ai/mastra/commit/547600d004e08ecb8b08c84312b535ae5b016c92), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`8acea4c`](https://github.com/mastra-ai/mastra/commit/8acea4cc5b97dcfd1e1179f9b40ca34c05f255cf), [`1bae2df`](https://github.com/mastra-ai/mastra/commit/1bae2df59020ede9a2a6096e6bf24500b06a0a86), [`4e206cf`](https://github.com/mastra-ai/mastra/commit/4e206cf1d2e486be84e0de9a9c8dbfd8bedeb222)]:
  - @mastra/core@1.84.0
  - @mastra/platform-workspace@1.13.1

## 0.1.0-alpha.1

### Minor Changes

- Added `PlatformBrowser`, a Stagehand browser backed by a Mastra Platform browser session. By default it provisions a session with `POST /v1/browsers/sessions` on the Platform and connects to the returned CDP URL; pass `cdpUrl` to connect to a session you already provisioned, with no token or API call. The access token falls back to `MASTRA_PLATFORM_ACCESS_TOKEN` / `MASTRA_PLATFORM_SECRET_KEY`, the project to `MASTRA_PROJECT_ID`, and the API URL to `MASTRA_BROWSER_API_URL`. `@mastra/platform` now depends on `@mastra/stagehand` at runtime. ([#29428](https://github.com/mastra-ai/mastra/pull/29428))

  ```ts
  import { PlatformBrowser } from '@mastra/platform';

  const agent = new Agent({ name: 'browser-agent', model, browser: new PlatformBrowser() });
  ```

- Added `@mastra/platform`: hosted Mastra Platform Memory and Knowledge clients, with Platform Sandbox and Filesystem re-exported from `@mastra/platform-workspace`. `PlatformMemory` is a drop-in `memory` for `Agent` that loads observations and recent messages from a Platform Memory instance and saves each turn back; observation and reflection run on the Platform. `PlatformMemoryClient` exposes the same API directly. Credentials fall back to `MASTRA_PLATFORM_ACCESS_TOKEN` / `MASTRA_PLATFORM_SECRET_KEY`. `PlatformMemory` uses `MASTRA_MEMORY_INSTANCE_ID`; `PlatformKnowledge` uses `MASTRA_KNOWLEDGE_INSTANCE_ID`. `PlatformKnowledge` takes every scope declaration and access rule from its instance, Memory's and Platform importers' included, and has no `scopes` option. Agents read imported pages when their runs hold the scope an importer's rule grants (for now `imports:all`). ([#29428](https://github.com/mastra-ai/mastra/pull/29428))

  ```ts
  import { PlatformMemory, PlatformKnowledge, PlatformSandbox, PlatformFilesystem } from '@mastra/platform';

  const agent = new Agent({ name: 'assistant', model, memory: new PlatformMemory() });
  ```

### Patch Changes

- `PlatformKnowledge` now supports listing pins: `knowledge_pin` with `kind: 'list'` pins a page's listing on hosted Knowledge instead of refusing it as an old storage adapter. ([#29428](https://github.com/mastra-ai/mastra/pull/29428))

- `PlatformMemory` fixes for read-only runs and working memory: ([#29428](https://github.com/mastra-ai/mastra/pull/29428))

  - A read-only run (`memory: { options: { readOnly: true } }`) now sees the thread's observations and unobserved messages, read through the Memory instance's read-only context route. Before, it got no stored context at all. It still saves nothing and starts no observation.
  - The `workingMemory` option now delivers what it says: `readonly` and `tool` add the resource's stored working memory to each run's prompt, read fresh each run; `tool` also tells the agent to update it with `updateWorkingMemory`; `off` leaves it out. Before, stored working memory never reached the prompt in any mode.

- Updated dependencies [[`0eb407e`](https://github.com/mastra-ai/mastra/commit/0eb407ebcce9d87e96cb399df5a3afb265fc2806)]:
  - @mastra/core@1.84.0-alpha.6

See [release notes](https://github.com/mastra-ai/mastra/releases) for published changes.

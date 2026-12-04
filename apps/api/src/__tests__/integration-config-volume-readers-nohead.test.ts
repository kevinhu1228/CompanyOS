/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from a local bare repository): with the flag `config_volume` on and no
 * config volume, the routes whose config reads moved onto the config source
 * in Config Volume Plan P3.7 read git. Flag on and a head:
 * `integration-config-volume-readers.test.ts`; flag off:
 * `integration-config-volume-readers-git.test.ts`.
 *
 * The fixtures and the suite are `helpers/config-volume-readers.ts`: each
 * workspace's git and config volume hold different config, so every answer
 * names its store.
 */
import { gitRouteSuite } from './helpers/config-volume-readers';

gitRouteSuite('nohead', 'kortix-cv-readers-nohead-');

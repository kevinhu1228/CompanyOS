/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from a local bare repository): with the flag `config_volume` off and a
 * volume head, the routes whose config reads moved onto the config source in
 * Config Volume Plan P3.7 read git, as before. Flag on and a head:
 * `integration-config-volume-readers.test.ts`; flag on and no head:
 * `integration-config-volume-readers-nohead.test.ts`.
 *
 * The fixtures and the suite are `helpers/config-volume-readers.ts`: each
 * workspace's git and config volume hold different config, so every answer
 * names its store.
 */
import { gitRouteSuite } from './helpers/config-volume-readers';

gitRouteSuite('off', 'kortix-cv-readers-git-');

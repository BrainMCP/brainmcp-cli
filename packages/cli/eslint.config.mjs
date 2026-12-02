import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import { nodePackageConfig } from '../../eslint.node-packages.mjs';

export default nodePackageConfig({ js, tseslint, tsconfigRootDir: import.meta.dirname });

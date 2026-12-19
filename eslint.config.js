import { config } from '@skilbjo/config-rc';

export default [
  ...config,
  {
    ignores: ['dist/', 'cdk.out/', 'target/', 'src/examples/'],
  },
];

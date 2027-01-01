import { ProjenCdkConstructLibrary } from '@gammarers/projen-projects';
const project = new ProjenCdkConstructLibrary({
  cdkVersion: '2.262.0',
  name: 'lambda-saturation-detector',
  description: 'Creates CloudWatch alarms when a Lambda function nears its timeout, its concurrent executions reach a threshold, or provisioned concurrency spills over, and notifies an existing SNS topic on ALARM.',
  keywords: [
    'aws',
    'cdk',
    'lambda',
    'cloudwatch',
    'alarm',
    'saturation',
    'sns',
    'duration',
    'concurrent-executions',
    'provisioned-concurrency',
  ],
  repositoryUrl: 'https://github.com/gammarers-aws-cdk-constructs/lambda-saturation-detector.git',
  releaseToNpm: true,
  npmTrustedPublishing: true,
  devDeps: [
    '@gammarers/projen-projects@^0.9.3',
  ],
});
project.synth();
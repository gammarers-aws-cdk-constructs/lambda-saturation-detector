import { App, Duration, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { ComparisonOperator, Metric, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch';
import { Alias, Code, Function, Runtime, type IAlias, type IFunction, type IVersion } from 'aws-cdk-lib/aws-lambda';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { LambdaSaturationDetector, type AlarmConfig, type DurationNearTimeoutOptions, type LambdaSaturationDetectorProps } from '../src';
import { applySignals, resolveAlarmConfig, type SignalDraft } from '../src/lambda-saturation-detector';

const createStack = () => {
  const app = new App();
  const stack = new Stack(app, 'TestStack');
  const alarmTopic = new Topic(stack, 'AlarmTopic');

  return { stack, alarmTopic };
};

const signal = (id: string, alarm?: AlarmConfig): SignalDraft => ({
  id,
  metric: new Metric({
    namespace: 'Test/Saturation',
    metricName: 'TestMetric',
    statistic: 'Sum',
    period: Duration.minutes(1),
  }),
  comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
  alarm,
});

describe('no signals', () => {
  test('creates no alarms when no signals are configured', () => {
    const { stack, alarmTopic } = createStack();
    const detector = new LambdaSaturationDetector(stack, 'Detector', { alarmTopic });

    expect(detector.alarmTopic).toBe(alarmTopic);

    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::CloudWatch::Alarm', 0);
    template.resourceCountIs('AWS::SNS::Topic', 1);
    expect(template.toJSON()).toMatchSnapshot();
  });
});

describe('alarm config', () => {
  test.each([
    {
      name: 'an omitted config',
      alarm: undefined,
      expected: {
        threshold: 1,
        periodSeconds: Duration.minutes(5).toSeconds(),
        evaluationPeriods: 1,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      },
    },
    {
      name: 'an empty config',
      alarm: {},
      expected: {
        threshold: 1,
        periodSeconds: Duration.minutes(5).toSeconds(),
        evaluationPeriods: 1,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      },
    },
    {
      name: 'overrides',
      alarm: {
        threshold: 0,
        period: Duration.minutes(10),
        evaluationPeriods: 3,
        treatMissingData: TreatMissingData.BREACHING,
      },
      expected: {
        threshold: 0,
        periodSeconds: Duration.minutes(10).toSeconds(),
        evaluationPeriods: 3,
        treatMissingData: TreatMissingData.BREACHING,
      },
    },
  ])('resolves alarm config for $name', ({ alarm, expected }) => {
    const resolved = resolveAlarmConfig(alarm);

    expect(resolved.threshold).toBe(expected.threshold);
    expect(resolved.period.toSeconds()).toBe(expected.periodSeconds);
    expect(resolved.evaluationPeriods).toBe(expected.evaluationPeriods);
    expect(resolved.treatMissingData).toBe(expected.treatMissingData);
  });
});

describe('applySignals', () => {
  test('creates an alarm with defaults and an ALARM action', () => {
    const { stack, alarmTopic } = createStack();

    applySignals(stack, alarmTopic, [signal('TestSignal')]);

    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::CloudWatch::Alarm', 1);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Threshold: 1,
      EvaluationPeriods: 1,
      TreatMissingData: 'notBreaching',
      ComparisonOperator: 'GreaterThanThreshold',
      AlarmActions: [stack.resolve(alarmTopic.topicArn)],
      OKActions: Match.absent(),
      InsufficientDataActions: Match.absent(),
      MetricName: 'TestMetric',
      Namespace: 'Test/Saturation',
      Period: Duration.minutes(5).toSeconds(),
      Statistic: 'Sum',
    });
  });

  test('creates no alarms when a later signal id is empty', () => {
    const { stack, alarmTopic } = createStack();

    expect(() => applySignals(stack, alarmTopic, [
      signal('ValidSignal'),
      signal(''),
    ])).toThrow('id is required.');

    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });
});

const worker = (stack: Stack) => Function.fromFunctionName(stack, 'Worker', 'worker');

const workerAlias = (stack: Stack) => {
  const lambdaFunction = new Function(stack, 'WorkerFn', {
    runtime: Runtime.NODEJS_20_X,
    handler: 'index.handler',
    code: Code.fromInline('exports.handler = async () => undefined;'),
  });

  return new Alias(stack, 'Live', {
    aliasName: 'live',
    version: lambdaFunction.currentVersion,
  });
};

const workerVersion = (stack: Stack): IVersion => {
  const lambdaFunction = new Function(stack, 'WorkerFn', {
    runtime: Runtime.NODEJS_20_X,
    handler: 'index.handler',
    code: Code.fromInline('exports.handler = async () => undefined;'),
  });

  return lambdaFunction.currentVersion;
};

const WatchTarget = Object.freeze({
  Function: 'function',
  Alias: 'alias',
  Version: 'version',
} as const);

type WatchTarget = typeof WatchTarget[keyof typeof WatchTarget];

const createWatchTarget = (stack: Stack, target: WatchTarget): IFunction => {
  if (target === WatchTarget.Function) {
    return worker(stack);
  }

  if (target === WatchTarget.Alias) {
    return workerAlias(stack);
  }

  return workerVersion(stack);
};

const expectQualifiedDimensions = (
  stack: Stack,
  metricName: string,
  functionName: string,
  qualifier: string,
) => {
  Template.fromStack(stack).hasResourceProperties('AWS::CloudWatch::Alarm', {
    MetricName: metricName,
    Dimensions: Match.arrayWith([
      Match.objectLike({
        Name: 'FunctionName',
        Value: stack.resolve(functionName),
      }),
      Match.objectLike({
        Name: 'Resource',
        Value: stack.resolve(`${functionName}:${qualifier}`),
      }),
    ]),
  });
};

const expectWatchDimensions = (
  stack: Stack,
  metricName: string,
  lambdaFunction: IFunction,
  target: WatchTarget,
) => {
  if (target === WatchTarget.Function) {
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: metricName,
      Dimensions: Match.arrayWith([
        Match.objectLike({
          Name: 'FunctionName',
          Value: stack.resolve(lambdaFunction.functionName),
        }),
      ]),
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: metricName,
      Dimensions: Match.not(Match.arrayWith([
        Match.objectLike({ Name: 'Resource' }),
      ])),
    });
    return;
  }

  if (target === WatchTarget.Alias) {
    // createWatchTarget returns an Alias for this target.
    const alias = lambdaFunction as IAlias;
    expectQualifiedDimensions(stack, metricName, alias.version.lambda.functionName, alias.aliasName);
    return;
  }

  // createWatchTarget returns a Version for this target.
  const version = lambdaFunction as IVersion;
  expectQualifiedDimensions(stack, metricName, version.lambda.functionName, version.version);
};

const watchTargets = Object.freeze([WatchTarget.Function, WatchTarget.Alias, WatchTarget.Version] as const);

const createDimensionDetector = (
  stack: Stack,
  lambdaFunction: IFunction,
  props: LambdaSaturationDetectorProps,
) => {
  new LambdaSaturationDetector(stack, 'Detector', {
    lambdaFunction,
    ...props,
  });
};

const ratioOptions = (field: 'p95Ratio' | 'p99Ratio', value: number): DurationNearTimeoutOptions => {
  if (field === 'p95Ratio') {
    return {
      timeout: Duration.seconds(10),
      p95Ratio: value,
    };
  }

  return {
    timeout: Duration.seconds(10),
    p99Ratio: value,
  };
};

const FunctionPresence = {
  Present: 'present',
  Omitted: 'omitted',
} as const;

type FunctionPresence = typeof FunctionPresence[keyof typeof FunctionPresence];

const expectDurationRejected = (
  durationNearTimeout: DurationNearTimeoutOptions,
  message: string,
  functionPresence: FunctionPresence,
) => {
  const { stack } = createStack();
  const lambdaFunction = functionPresence === FunctionPresence.Present ? worker(stack) : undefined;

  expect(() => new LambdaSaturationDetector(stack, 'Detector', {
    lambdaFunction,
    durationNearTimeout,
  })).toThrow(message);
  Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 0);
};

const expectDurationAlarm = (
  stack: Stack,
  alarmTopic: Topic | undefined,
  statistic: string,
  threshold: number,
) => {
  Template.fromStack(stack).hasResourceProperties('AWS::CloudWatch::Alarm', {
    Threshold: threshold,
    EvaluationPeriods: 1,
    TreatMissingData: 'notBreaching',
    ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    ExtendedStatistic: statistic,
    MetricName: 'Duration',
    Namespace: 'AWS/Lambda',
    Period: Duration.minutes(5).toSeconds(),
    AlarmActions: alarmTopic === undefined ? Match.absent() : [stack.resolve(alarmTopic.topicArn)],
    OKActions: Match.absent(),
    InsufficientDataActions: Match.absent(),
    Dimensions: Match.arrayWith([
      Match.objectLike({ Name: 'FunctionName' }),
    ]),
  });
};

describe('duration near timeout', () => {
  test('creates a p95 duration alarm with an ALARM action', () => {
    const { stack, alarmTopic } = createStack();
    const detector = new LambdaSaturationDetector(stack, 'Detector', {
      alarmTopic,
      lambdaFunction: worker(stack),
      durationNearTimeout: {
        timeout: Duration.seconds(10),
        p95Ratio: 0.8,
      },
    });

    expect(detector.alarmTopic).toBe(alarmTopic);
    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 1);
    expectDurationAlarm(stack, alarmTopic, 'p95', 8_000);
  });

  test('creates a p99 duration alarm', () => {
    const { stack, alarmTopic } = createStack();

    new LambdaSaturationDetector(stack, 'Detector', {
      alarmTopic,
      lambdaFunction: worker(stack),
      durationNearTimeout: {
        timeout: Duration.seconds(10),
        p99Ratio: 0.95,
      },
    });

    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 1);
    expectDurationAlarm(stack, alarmTopic, 'p99', 9_500);
  });

  test('creates p95 and p99 duration alarms', () => {
    const { stack, alarmTopic } = createStack();

    new LambdaSaturationDetector(stack, 'Detector', {
      alarmTopic,
      lambdaFunction: worker(stack),
      durationNearTimeout: {
        timeout: Duration.seconds(10),
        p95Ratio: 0.8,
        p99Ratio: 0.95,
      },
    });

    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::CloudWatch::Alarm', 2);
    expectDurationAlarm(stack, alarmTopic, 'p95', 8_000);
    expectDurationAlarm(stack, alarmTopic, 'p99', 9_500);
  });

  test('accepts a ratio of 1', () => {
    const { stack, alarmTopic } = createStack();

    new LambdaSaturationDetector(stack, 'Detector', {
      alarmTopic,
      lambdaFunction: worker(stack),
      durationNearTimeout: {
        timeout: Duration.seconds(10),
        p95Ratio: 1,
      },
    });

    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 1);
    expectDurationAlarm(stack, alarmTopic, 'p95', 10_000);
  });

  test('creates a duration alarm without an alarm action when the topic is omitted', () => {
    const { stack } = createStack();
    const detector = new LambdaSaturationDetector(stack, 'Detector', {
      lambdaFunction: worker(stack),
      durationNearTimeout: {
        timeout: Duration.seconds(10),
        p95Ratio: 0.8,
      },
    });

    expect(detector.alarmTopic).toBeUndefined();
    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 1);
    expectDurationAlarm(stack, undefined, 'p95', 8_000);
  });

  test.each([
    ['p95Ratio', 0, 'p95Ratio must be greater than 0 and at most 1.'],
    ['p95Ratio', 1.1, 'p95Ratio must be greater than 0 and at most 1.'],
    ['p95Ratio', Number.NaN, 'p95Ratio must be greater than 0 and at most 1.'],
    ['p99Ratio', 0, 'p99Ratio must be greater than 0 and at most 1.'],
    ['p99Ratio', 1.1, 'p99Ratio must be greater than 0 and at most 1.'],
    ['p99Ratio', Number.NaN, 'p99Ratio must be greater than 0 and at most 1.'],
  ] as const)('rejects %s %p', (field, value, message) => {
    expectDurationRejected(ratioOptions(field, value), message, FunctionPresence.Present);
  });

  test('rejects a timeout of 0', () => {
    expectDurationRejected({
      timeout: Duration.millis(0),
      p95Ratio: 1,
    }, 'timeout must be greater than 0.', FunctionPresence.Present);
  });

  test('rejects duration options when both ratios are omitted', () => {
    expectDurationRejected({
      timeout: Duration.seconds(10),
    }, 'p95Ratio or p99Ratio is required.', FunctionPresence.Omitted);
  });

  test.each(['p95Ratio', 'p99Ratio'] as const)('rejects a rounded threshold of 0 for %s', (field) => {
    const durationNearTimeout: DurationNearTimeoutOptions = {
      timeout: Duration.millis(1),
      p95Ratio: field === 'p95Ratio' ? 0.4 : undefined,
      p99Ratio: field === 'p99Ratio' ? 0.4 : undefined,
    };
    const message = field === 'p95Ratio'
      ? 'timeout and p95Ratio round to a threshold below 1.'
      : 'timeout and p99Ratio round to a threshold below 1.';

    expectDurationRejected(durationNearTimeout, message, FunctionPresence.Present);
  });

  test('requires lambdaFunction when durationNearTimeout is set', () => {
    expectDurationRejected({
      timeout: Duration.seconds(10),
      p95Ratio: 0.8,
    }, 'lambdaFunction is required.', FunctionPresence.Omitted);
  });

  test('creates no alarms when one duration ratio is invalid', () => {
    expectDurationRejected({
      timeout: Duration.seconds(10),
      p95Ratio: 0.8,
      p99Ratio: Number.NaN,
    }, 'p99Ratio must be greater than 0 and at most 1.', FunctionPresence.Present);
  });
});

const expectConcurrentAlarm = (stack: Stack, threshold: number) => {
  Template.fromStack(stack).hasResourceProperties('AWS::CloudWatch::Alarm', {
    Threshold: threshold,
    EvaluationPeriods: 1,
    TreatMissingData: 'notBreaching',
    ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    Statistic: 'Maximum',
    ExtendedStatistic: Match.absent(),
    MetricName: 'ConcurrentExecutions',
    Namespace: 'AWS/Lambda',
    Period: Duration.minutes(5).toSeconds(),
    Dimensions: Match.arrayWith([
      Match.objectLike({ Name: 'FunctionName' }),
    ]),
  });
};

describe('concurrent executions', () => {
  test('creates a concurrent executions alarm with Maximum and the given threshold', () => {
    const { stack, alarmTopic } = createStack();

    new LambdaSaturationDetector(stack, 'Detector', {
      alarmTopic,
      lambdaFunction: worker(stack),
      concurrentExecutions: { threshold: 25 },
    });

    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 1);
    expectConcurrentAlarm(stack, 25);
  });

  test('does not let alarmConfig.threshold change the concurrent executions alarm', () => {
    const { stack, alarmTopic } = createStack();

    new LambdaSaturationDetector(stack, 'Detector', {
      alarmTopic,
      lambdaFunction: worker(stack),
      alarmConfig: { threshold: 7 },
      concurrentExecutions: { threshold: 25 },
    });

    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 1);
    expectConcurrentAlarm(stack, 25);
  });

  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects concurrent executions threshold %p',
    (threshold) => {
      const { stack } = createStack();

      expect(() => new LambdaSaturationDetector(stack, 'Detector', {
        lambdaFunction: worker(stack),
        concurrentExecutions: { threshold },
      })).toThrow('threshold must be a finite number greater than 0.');
      Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 0);
    },
  );

  test('requires lambdaFunction when concurrentExecutions is set', () => {
    const { stack } = createStack();

    expect(() => new LambdaSaturationDetector(stack, 'Detector', {
      concurrentExecutions: { threshold: 25 },
    })).toThrow('lambdaFunction is required.');
    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });

  test('creates no alarms when concurrent executions is invalid after a valid duration signal', () => {
    const { stack } = createStack();

    expect(() => new LambdaSaturationDetector(stack, 'Detector', {
      lambdaFunction: worker(stack),
      durationNearTimeout: {
        timeout: Duration.seconds(10),
        p95Ratio: 0.8,
      },
      concurrentExecutions: { threshold: 0 },
    })).toThrow('threshold must be a finite number greater than 0.');
    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });
});

const expectSpilloverAlarm = (
  stack: Stack,
  threshold: number,
  dimensions: {
    readonly functionName?: unknown;
    readonly resource?: unknown;
  } = {},
) => {
  const template = Template.fromStack(stack);
  const expectedDimensions = dimensions.resource === undefined
    ? Match.not(Match.arrayWith([Match.objectLike({ Name: 'Resource' })]))
    : Match.arrayWith([
      Match.objectLike({
        Name: 'FunctionName',
        Value: dimensions.functionName,
      }),
      Match.objectLike({ Name: 'Resource', Value: dimensions.resource }),
    ]);

  template.hasResourceProperties('AWS::CloudWatch::Alarm', {
    Threshold: threshold,
    EvaluationPeriods: 1,
    TreatMissingData: 'notBreaching',
    ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    Statistic: 'Sum',
    MetricName: 'ProvisionedConcurrencySpilloverInvocations',
    Namespace: 'AWS/Lambda',
    Period: Duration.minutes(5).toSeconds(),
    Dimensions: expectedDimensions,
  });

  if (dimensions.resource !== undefined) {
    return;
  }

  template.hasResourceProperties('AWS::CloudWatch::Alarm', {
    MetricName: 'ProvisionedConcurrencySpilloverInvocations',
    Dimensions: Match.arrayWith([
      Match.objectLike({ Name: 'FunctionName' }),
    ]),
  });
};

describe('provisioned concurrency spillover', () => {
  test('watches FunctionName only when lambdaFunction is a Function', () => {
    const { stack, alarmTopic } = createStack();

    new LambdaSaturationDetector(stack, 'Detector', {
      alarmTopic,
      lambdaFunction: worker(stack),
      provisionedConcurrencySpillover: {},
    });

    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 1);
    expectSpilloverAlarm(stack, 1);
  });

  test('uses functionName:alias as Resource when lambdaFunction is an Alias', () => {
    const { stack, alarmTopic } = createStack();
    const alias = workerAlias(stack);

    new LambdaSaturationDetector(stack, 'Detector', {
      alarmTopic,
      lambdaFunction: alias,
      provisionedConcurrencySpillover: {},
    });

    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 1);
    expectSpilloverAlarm(stack, 1, {
      functionName: stack.resolve(alias.lambda.functionName),
      resource: stack.resolve({
        'Fn::Join': ['', [alias.lambda.functionName, ':live']],
      }),
    });
  });

  test('uses alarmConfig.threshold when the spillover threshold is omitted', () => {
    const { stack } = createStack();

    new LambdaSaturationDetector(stack, 'Detector', {
      lambdaFunction: worker(stack),
      alarmConfig: { threshold: 4 },
      provisionedConcurrencySpillover: {},
    });

    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 1);
    expectSpilloverAlarm(stack, 4);
  });

  test('prefers an explicit spillover threshold over alarmConfig.threshold', () => {
    const { stack } = createStack();
    const alias = workerAlias(stack);

    new LambdaSaturationDetector(stack, 'Detector', {
      lambdaFunction: alias,
      alarmConfig: { threshold: 4 },
      provisionedConcurrencySpillover: {
        threshold: 9,
      },
    });

    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 1);
    expectSpilloverAlarm(stack, 9, {
      functionName: stack.resolve(alias.lambda.functionName),
      resource: stack.resolve({
        'Fn::Join': ['', [alias.lambda.functionName, ':live']],
      }),
    });
  });

  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects spillover threshold %p',
    (threshold) => {
      const { stack } = createStack();

      expect(() => new LambdaSaturationDetector(stack, 'Detector', {
        lambdaFunction: worker(stack),
        provisionedConcurrencySpillover: { threshold },
      })).toThrow('threshold must be a finite number greater than 0.');
      Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 0);
    },
  );

  test('requires lambdaFunction when provisionedConcurrencySpillover is set', () => {
    const { stack } = createStack();

    expect(() => new LambdaSaturationDetector(stack, 'Detector', {
      provisionedConcurrencySpillover: {},
    })).toThrow('lambdaFunction is required.');
    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });

  test('creates no alarms when spillover is invalid after valid signals', () => {
    const { stack } = createStack();

    expect(() => new LambdaSaturationDetector(stack, 'Detector', {
      lambdaFunction: worker(stack),
      durationNearTimeout: {
        timeout: Duration.seconds(10),
        p95Ratio: 0.8,
      },
      concurrentExecutions: { threshold: 25 },
      provisionedConcurrencySpillover: { threshold: 0 },
    })).toThrow('threshold must be a finite number greater than 0.');
    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });
});

const everySignal = {
  durationNearTimeout: {
    timeout: Duration.seconds(10),
    p95Ratio: 0.8,
    p99Ratio: 0.95,
  },
  concurrentExecutions: { threshold: 25 },
  provisionedConcurrencySpillover: {},
};

interface AlarmActionProperties {
  readonly MetricName?: string;
  readonly AlarmActions?: unknown[];
  readonly OKActions?: unknown[];
  readonly InsufficientDataActions?: unknown[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const isOptionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === 'string';

const isOptionalUnknownArray = (value: unknown): value is unknown[] | undefined =>
  value === undefined || Array.isArray(value);

const alarmActionProperties = (resource: unknown): AlarmActionProperties => {
  if (!isRecord(resource) || !isRecord(resource.Properties)) {
    throw new Error('alarm resource is missing Properties.');
  }

  const properties = resource.Properties;
  if (!isOptionalString(properties.MetricName)
    || !isOptionalUnknownArray(properties.AlarmActions)
    || !isOptionalUnknownArray(properties.OKActions)
    || !isOptionalUnknownArray(properties.InsufficientDataActions)) {
    throw new Error('alarm resource properties have an unexpected shape.');
  }

  return {
    MetricName: properties.MetricName,
    AlarmActions: properties.AlarmActions,
    OKActions: properties.OKActions,
    InsufficientDataActions: properties.InsufficientDataActions,
  };
};

const expectEveryAlarmAction = (stack: Stack, alarmTopic: Topic | undefined) => {
  const alarms = Object.values(Template.fromStack(stack).findResources('AWS::CloudWatch::Alarm'))
    .map((resource) => alarmActionProperties(resource));

  expect(alarms).toHaveLength(4);
  expect(alarms.filter((alarm) => alarm.MetricName === 'Duration')).toHaveLength(2);
  expect(alarms.map((alarm) => alarm.MetricName)).toEqual(expect.arrayContaining([
    'ConcurrentExecutions',
    'ProvisionedConcurrencySpilloverInvocations',
  ]));

  for (const alarm of alarms) {
    expect(alarm.OKActions).toBeUndefined();
    expect(alarm.InsufficientDataActions).toBeUndefined();
    if (alarmTopic === undefined) {
      expect(alarm.AlarmActions).toBeUndefined();
      continue;
    }

    expect(alarm.AlarmActions).toEqual([stack.resolve(alarmTopic.topicArn)]);
  }
};

describe('every signal', () => {
  test.each([
    {
      name: 'duration',
      signals: {
        ...everySignal,
        durationNearTimeout: {
          timeout: Duration.seconds(10),
          p95Ratio: 0.8,
          p99Ratio: Number.NaN,
        },
      },
      message: 'p99Ratio must be greater than 0 and at most 1.',
    },
    {
      name: 'concurrent executions',
      signals: {
        ...everySignal,
        concurrentExecutions: { threshold: 0 },
      },
      message: 'threshold must be a finite number greater than 0.',
    },
    {
      name: 'provisioned concurrency spillover',
      signals: {
        ...everySignal,
        provisionedConcurrencySpillover: { threshold: 0 },
      },
      message: 'threshold must be a finite number greater than 0.',
    },
  ])('creates no alarms when every signal is set and $name is invalid', ({ signals, message }) => {
    const { stack } = createStack();

    expect(() => new LambdaSaturationDetector(stack, 'Detector', {
      lambdaFunction: worker(stack),
      ...signals,
    })).toThrow(message);
    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });

  test('notifies only ALARM for every signal when a topic is provided', () => {
    const { stack, alarmTopic } = createStack();

    new LambdaSaturationDetector(stack, 'Detector', {
      alarmTopic,
      lambdaFunction: worker(stack),
      ...everySignal,
    });

    expectEveryAlarmAction(stack, alarmTopic);
  });

  test('omits alarm actions for every signal when the topic is omitted', () => {
    const { stack } = createStack();

    new LambdaSaturationDetector(stack, 'Detector', {
      lambdaFunction: worker(stack),
      ...everySignal,
    });

    expectEveryAlarmAction(stack, undefined);
  });
});

const TopicPresence = {
  Present: 'present',
  Omitted: 'omitted',
} as const;

type TopicPresence = typeof TopicPresence[keyof typeof TopicPresence];

describe('metric dimensions', () => {
  test.each(watchTargets)('sets duration dimensions for a %s', (target) => {
    const { stack } = createStack();
    const lambdaFunction = createWatchTarget(stack, target);

    createDimensionDetector(stack, lambdaFunction, {
      durationNearTimeout: {
        timeout: Duration.seconds(10),
        p95Ratio: 0.8,
      },
    });

    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 1);
    expectWatchDimensions(stack, 'Duration', lambdaFunction, target);
  });

  test.each(watchTargets)('sets concurrent executions dimensions for a %s', (target) => {
    const { stack } = createStack();
    const lambdaFunction = createWatchTarget(stack, target);

    createDimensionDetector(stack, lambdaFunction, {
      concurrentExecutions: { threshold: 25 },
    });

    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 1);
    expectWatchDimensions(stack, 'ConcurrentExecutions', lambdaFunction, target);
  });

  test.each(watchTargets)('sets spillover dimensions for a %s', (target) => {
    const { stack } = createStack();
    const lambdaFunction = createWatchTarget(stack, target);

    createDimensionDetector(stack, lambdaFunction, {
      provisionedConcurrencySpillover: {},
    });

    Template.fromStack(stack).resourceCountIs('AWS::CloudWatch::Alarm', 1);
    expectWatchDimensions(stack, 'ProvisionedConcurrencySpilloverInvocations', lambdaFunction, target);
  });
});

describe('templates', () => {
  test.each([
    {
      name: 'duration with a topic',
      topic: TopicPresence.Present,
      signals: {
        durationNearTimeout: everySignal.durationNearTimeout,
      },
    },
    {
      name: 'concurrent executions with a topic',
      topic: TopicPresence.Present,
      signals: {
        concurrentExecutions: everySignal.concurrentExecutions,
      },
    },
    {
      name: 'provisioned concurrency spillover with a topic',
      topic: TopicPresence.Present,
      signals: {
        provisionedConcurrencySpillover: {},
      },
    },
    {
      name: 'every signal with a topic',
      topic: TopicPresence.Present,
      signals: everySignal,
    },
    {
      name: 'every signal without a topic',
      topic: TopicPresence.Omitted,
      signals: everySignal,
    },
  ])('matches the template for $name', ({ topic, signals }) => {
    const { stack, alarmTopic } = createStack();

    new LambdaSaturationDetector(stack, 'Detector', {
      alarmTopic: topic === TopicPresence.Present ? alarmTopic : undefined,
      lambdaFunction: worker(stack),
      ...signals,
    });

    expect(Template.fromStack(stack).toJSON()).toMatchSnapshot();
  });
});

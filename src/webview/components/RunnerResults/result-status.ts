type Result = { status: string };

type RunnerItem = {
  status: string;
  testResults?: Result[] | null;
  assertionResults?: Result[] | null;
  preRequestTestResults?: Result[] | null;
  postResponseTestResults?: Result[] | null;
};

// A cancellation can follow an already recorded failure. Keep it visible
// in the Failed filter independently of whether the request completed.
export const anyTestFailed = (item: RunnerItem): boolean => {
  return item.status === 'error'
    || [item.testResults, item.assertionResults, item.preRequestTestResults, item.postResponseTestResults]
      .some((results) => results?.some((result) => result.status === 'fail'));
};

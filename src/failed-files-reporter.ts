// node --test 사용자 정의 reporter (test-runner.ts가 --test-reporter로 넘긴다).
// 실패한 테스트가 든 파일의 경로를 한 줄에 하나씩 낸다. 실패 시 재실행(spec 5절)에서 실패한 파일만 다시 돌리는 데 쓴다.
// node --test 부모 프로세스가 직접 불러오므로(src에서는 타입 제거, dist에서는 .js) 다른 모듈을 import하지 않는다.

interface TestEvent {
  type: string;
  data?: { file?: unknown };
}

export default async function* failedFilesReporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const seen = new Set<string>();
  for await (const event of source) {
    const file = event.data?.file;
    if (event.type !== "test:fail" || typeof file !== "string" || seen.has(file)) continue;
    seen.add(file);
    yield `${file}\n`;
  }
}

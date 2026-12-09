// 테스트 선정 (spec 5절). 순수 함수: 파일이 있는지는 호출하는 쪽이 exists로 알려 준다.
// 영향 파일(고성능 분석 결과) 기반 선정은 U7·U8 이후에 붙인다. 지금은 바뀐 파일만 본다.

export type TestSelection =
  /** 이름 규칙으로 찾은 테스트 파일만 실행 */
  | { mode: "selected"; testFiles: string[]; untestedFiles: string[] }
  /** 맞는 테스트가 하나도 없음 → 전체 실행 */
  | { mode: "all"; testFiles: []; untestedFiles: string[] };

const TEST_FILE = /\.test\.ts$/;
/** 이름 규칙 대상(코드 파일). 타입 선언(.d.ts)은 테스트 대상이 아니다 */
const SOURCE_FILE = /^(?!.*\.d\.ts$).*\.ts$/;

export function isTestFile(path: string): boolean {
  return TEST_FILE.test(path);
}

/** 이름 규칙: src/x.ts → src/x.test.ts (같은 폴더). 코드 파일이 아니면 null */
export function testFileFor(path: string): string | null {
  if (isTestFile(path) || !SOURCE_FILE.test(path)) return null;
  return path.replace(/\.ts$/, ".test.ts");
}

/**
 * 바뀐 파일 → 실행할 테스트 파일.
 * - 바뀐 파일이 테스트 파일이면 그 자체, 코드 파일이면 이름 규칙으로 찾은 테스트 파일
 * - exists가 true인 파일만 고른다(지워진 테스트, 아직 없는 테스트 제외)
 * - 고른 것이 하나도 없으면 전체 실행
 * - untestedFiles: 맞는 테스트 파일이 없는 바뀐 코드 파일. 문서·설정 등 코드 파일이 아닌 것은 넣지 않는다
 * 결과 목록은 중복을 없애고 정렬한다.
 */
export function selectTests(changedFiles: readonly string[], exists: (path: string) => boolean): TestSelection {
  const testFiles = new Set<string>();
  const untestedFiles = new Set<string>();

  for (const file of changedFiles) {
    if (isTestFile(file)) {
      if (exists(file)) testFiles.add(file);
      continue;
    }
    const testFile = testFileFor(file);
    if (testFile === null) continue;
    if (exists(testFile)) testFiles.add(testFile);
    else untestedFiles.add(file);
  }

  const untested = [...untestedFiles].sort();
  if (testFiles.size === 0) return { mode: "all", testFiles: [], untestedFiles: untested };
  return { mode: "selected", testFiles: [...testFiles].sort(), untestedFiles: untested };
}

// 환경 변수 읽기. 값 검증은 기능 단위에서 필요한 항목이 생길 때 추가한다.
function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`환경 변수 ${name}이(가) 없습니다`);
  }
  return value;
}

export interface Config {
  port: number;
  databaseUrl: string;
  redisUrl: string;
}

export function loadConfig(): Config {
  return {
    port: Number(process.env.PORT ?? 3000),
    databaseUrl: required("DATABASE_URL"),
    redisUrl: required("REDIS_URL"),
  };
}

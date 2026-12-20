/** 工作区文件面的稳定错误；status/code 由 HTTP 层直接映射。 */
export class WorkspaceFilesError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "WorkspaceFilesError";
    this.status = status;
    this.code = code;
  }
}

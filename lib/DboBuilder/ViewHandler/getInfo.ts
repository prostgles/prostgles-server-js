import { type TableInfo as TInfo } from "prostgles-types/dist";
import type { ParsedTableRule } from "../../PublishParser/PublishParser";
import type { LocalParams } from "../DboBuilder";
import { getRawInfo } from "./getRawInfo";
import { getClientTableSchema } from "../getColumns";
import type { ViewHandler } from "./ViewHandler";

export async function getInfo(
  this: ViewHandler,
  lang?: string,
  _param2?: any,
  _param3?: any,
  tableRules?: ParsedTableRule,
  localParams?: LocalParams,
): Promise<TInfo> {
  await this._log({
    command: "getInfo",
    localParams,
    data: { lang },
    duration: 0,
  });
  if (!this.dboBuilder.prostgles.opts.modifyClientSchema) {
    return getRawInfo.call(this, lang, tableRules, localParams);
  }
  const schema = await getClientTableSchema(this, tableRules, localParams, lang);
  const { columns: _columns, name: _name, ...info } = schema;
  return info;
}

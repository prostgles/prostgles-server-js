import { getFunctionInputSchema, getJSONBTSTypes } from "prostgles-types";
import type { TableSchema } from "../DboBuilder/DboBuilder";
import type { ProstglesInitOptions } from "../ProstglesTypes";
import type { ServerFunctionDefinition } from "../PublishParser/defineServerFunction";
import { getServerFunctionReturnTypes } from "./getServerFunctionReturnTypes";

export const getFunctionsTypescriptSchema = (
  {
    tsGeneratedTypesFunctionsPath,
    tsGeneratedTypesDir,
  }: Pick<ProstglesInitOptions, "tsGeneratedTypesFunctionsPath" | "tsGeneratedTypesDir">,
  tablesOrViews: TableSchema[],
  resolvedFunctions: Map<string, ServerFunctionDefinition>,
) => {
  const functionReturnTypes =
    !resolvedFunctions.size || !tsGeneratedTypesFunctionsPath ?
      undefined
    : getServerFunctionReturnTypes(tsGeneratedTypesFunctionsPath, tsGeneratedTypesDir);
  const methodDefinitions = Array.from(resolvedFunctions.entries()).map(
    ([name, { inputSchema }]) => {
      const inputType =
        inputSchema ?
          getJSONBTSTypes(tablesOrViews, getFunctionInputSchema(inputSchema), {
            strictUnions: true,
          })
        : "";
      const argumentTypes =
        inputType ? `args:${inputType.startsWith("\n") ? "" : " "}${inputType}` : "";

      const removeSemicolon = (v: string) =>
        v.trim().endsWith(";") ? v.trim().slice(0, -1) : v.trim();
      const returnType = removeSemicolon(functionReturnTypes?.get(name) ?? "unknown");
      const returnTypePromise =
        !returnType.startsWith("Promise<") ? `Promise<${returnType}>` : returnType;
      return `  ${JSON.stringify(name)}: (${removeSemicolon(argumentTypes)}) => ${returnTypePromise};`;
    },
  );
  if (methodDefinitions.length) {
    return ["\n", `export type GeneratedFunctionSchema = {`, ...methodDefinitions, `}`].join("\n");
  } else {
    return "export type GeneratedFunctionSchema = Record<string, never>;";
  }
};

import { omitKeys, type FunctionInputSchema, type JSONB } from "prostgles-types";
import { getJobParamSchema } from "./getJobParams";
import type { JobControlOperation, JobParamSchema, ParamsSchema } from "./JobTypes";
import { getJobControlOperationInput, type JobControlOperations } from "./jobControlFunctionUtils";

export const getJobControlInput = <
  Schema extends ParamsSchema,
  Selection extends JobControlOperations,
  const Start extends JSONB.ObjectType["type"],
  const Existing extends JSONB.ObjectType["type"],
  AllowParamOverrides extends true | undefined,
>({
  params,
  selection,
  start,
  existing,
  allowParamOverrides,
}: {
  params: Schema | undefined;
  selection: Selection;
  start: Start;
  existing: Existing;
  allowParamOverrides?: AllowParamOverrides;
}) => {
  const overrides = { type: getParamFields(params), optional: true } as const;
  const cases = {
    startOrRetry: {
      operation: { enum: ["startOrRetry"] },
      ...start,
      params: overrides,
    },
    rerun: { operation: { enum: ["rerun"] }, ...existing, params: overrides },
    cancel: { operation: { enum: ["cancel"] }, ...existing },
  } as const satisfies {
    [Op in JobControlOperation]: JSONB.ObjectType["type"] & { operation: { enum: readonly [Op] } };
  };

  const fixedFields = { ...start, ...getJobControlOperationInput(selection) };
  type Cases = typeof cases;
  type Input =
    AllowParamOverrides extends undefined ? typeof fixedFields
    : Selection extends readonly JobControlOperation[] ?
      readonly [Cases[Selection[number]], ...Cases[Selection[number]][]]
    : Omit<Cases[Extract<Selection, JobControlOperation>], "operation">;
  const operations: JobControlOperations = selection;
  const input = (() => {
    if (!allowParamOverrides) {
      return fixedFields;
    }
    if (typeof operations === "string") {
      return omitKeys(cases[operations], ["operation"]);
    }
    const [first, ...rest] = operations;
    return [cases[first], ...rest.map((operation) => cases[operation])] as const;
  })() satisfies FunctionInputSchema;
  return input as Input;
};

const getParamFields = <Schema extends ParamsSchema>(params: Schema | undefined) => {
  const fields = Object.fromEntries(
    Object.entries<ParamsSchema[string]>(params ?? {}).map(
      ([key, field]) =>
        [
          key,
          { ...getJobParamSchema(field), optional: true } satisfies JSONB.JSONBSchema & {
            optional: true;
          },
        ] as const,
    ),
  );
  return fields as {
    [Key in keyof Schema]: Extract<
      Omit<JobParamSchema<Schema[Key]>, "optional"> & { optional: true },
      JSONB.FieldType
    >;
  };
};

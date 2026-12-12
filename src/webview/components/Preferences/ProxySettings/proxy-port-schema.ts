import * as Yup from 'yup';

// Formik uses an empty string for a cleared number input. Only omission
// selects the manual proxy default; explicit zero must fail range validation.
export const proxyPortSchema = Yup.number()
  .min(1)
  .max(65535)
  .integer()
  .typeError('Specify port between 1 and 65535')
  .nullable()
  .transform((value, originalValue) => {
    if (originalValue === '' || originalValue === null) {
      return null;
    }

    // Configuration saves the original input, so accept the same decimal
    // strings as the transport even when Yup could coerce other formats.
    return typeof originalValue === 'string' && !/^\d+$/.test(originalValue) ? NaN : value;
  });

/** Inactive manual fields cannot prevent saving Off/System mode. */
export const normalizeInactiveProxyPort = <T extends { disabled?: boolean; inherit?: boolean; config?: { port?: unknown } }>(
  values: T, savedPort: unknown
): T => {
  if (!(values?.disabled || values?.inherit) || !values.config || proxyPortSchema.isValidSync(values.config.port)) {
    return values;
  }

  return {
    ...values,
    config: { ...values.config, port: proxyPortSchema.isValidSync(savedPort) ? savedPort : null }
  };
};

/** Both manual and automatic saves share this validation. */
export const isCollectionProxyPortValid = (proxy: unknown): boolean => {
  const value = proxy as { inherit?: boolean; disabled?: boolean; config?: { port?: unknown } } | null | undefined;

  return value?.inherit !== false || Boolean(value.disabled) || proxyPortSchema.isValidSync(value.config?.port);
};

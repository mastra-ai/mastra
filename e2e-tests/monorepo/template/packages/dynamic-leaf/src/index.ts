// An enum can't run through Node's type stripping, so this package only works when the build transpiles it.
enum Prefix {
  Lazy = 'lazy',
}

export const prefix = (): string => Prefix.Lazy;

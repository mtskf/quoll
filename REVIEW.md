# Code review rules

## Code that writes structured text

When a change generates or rewrites structured text such as Markdown, trace concrete inputs through the actual parser or renderer that consumes the output, including the surrounding context where applicable. Check that the intended text, formatting and link targets survive. Try syntax characters inside values, escape sequences, character references, punctuation and whitespace at span boundaries, and non-ASCII whitespace.

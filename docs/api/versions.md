# Versions and deprecation

The version is in the address: `/v1`. Inside `/v1` we only add. Your program keeps working if it follows two rules:

1. **Ignore what you do not know**: new fields in an answer, new record types and kinds of change in the feed.
2. **Accept values you do not know** where a field has a list of values, and error codes you do not know.

These can come at any time, without a notice: new routes, new optional fields in a request, new fields in an answer, new values, new error
codes. They are in the [Changelog](CHANGELOG.md).

## When a part goes away

Nothing is deprecated today. When a route or a field is to go away, its answers carry these headers from then on:

| Header | Meaning |
|---|---|
| `Deprecation` | since when it is deprecated, as `@` and a time in seconds |
| `Sunset` | the day from which it may be gone. It is at least 12 months after the day in `Deprecation` |
| `Link` | an address with more about it (`rel="deprecation"` or `rel="sunset"`) |

Let your program write a line to your log when it sees one of these headers. You then hear of it in time, whoever reads the changelog.

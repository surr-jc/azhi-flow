# Run inputs

A workflow's `inputs` is a JSON Schema. The Start run form builds one field per property.

## Attach a file to an input

A text or JSON input can take its value from a file. It is off unless the input declares
`contentMediaType`:

```yaml
inputs:
  type: object
  properties:
    requirements:
      type: string
      title: Requirements
      contentMediaType: text/plain
```

To turn it on for an existing workflow, add the line in the editor under **Inputs (JSON schema)**, or ask
the builder, then publish a new version.

- The Start run form then shows **Attach file** beside the field. The whole file becomes the input value.
- Any extension works if the content is UTF-8 text, or UTF-16 with a byte order mark. PDF, Word and
  Excel files are not text and are refused.
- The limit is 200 KB. A larger, empty or binary file is refused; nothing is cut off.
- Number, yes/no, choice and comma-separated list inputs have no button.
- Attaching is part of the Start run form only, not the schedule or approval forms, the assistant or
  Slack. The 200 KB limit is not applied to inputs sent through the API or CLI.

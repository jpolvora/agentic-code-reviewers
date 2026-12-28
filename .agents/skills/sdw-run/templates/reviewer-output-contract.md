## Output Contract
Write your review verdict JSON to the designated report file. Output JSON only, no surrounding markdown:
```json
{
  "passed": true,
  "blockingCount": 0,
  "findings": [
    {
      "id": "CR-001",
      "defectClass": "defect-category-identifier",
      "file": "path/to/file.js",
      "line": 10,
      "evidence": "Concrete description of the failing behavior",
      "suggestedFix": "- old\n+ new",
      "otherLocations": ["path/to/sibling.js:25"],
      "severity": "critical"
    }
  ],
  "probes": [
    {
      "hypothesis": "Boundary input is handled without crashing",
      "command": "node -e \"process.exit(0)\"",
      "outcome": "pass"
    }
  ],
  "summary": "Summary of findings or clean review approval."
}
```

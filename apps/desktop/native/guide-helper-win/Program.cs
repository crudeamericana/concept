using System.Text.Json.Nodes;

// Windows Guide Mode capture helper (protocol v1, JSONL over stdin/stdout).
// Full UIAutomation ElementFromPoint + SetWindowsHookEx + Windows.Media.Ocr
// integration lands in Stage 5B/5C on Windows runners.

static void Emit(JsonObject obj)
{
    Console.Out.WriteLine(obj.ToJsonString());
    Console.Out.Flush();
}

static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

Emit(new JsonObject
{
    ["type"] = "ready",
    ["protocolVersion"] = 1,
    ["platform"] = "win32",
    ["ocrAvailable"] = false
});

string? activeSessionId = null;
bool paused = false;
int seq = 0;
long sessionStartMs = 0;

string? line;
while ((line = Console.In.ReadLine()) != null)
{
    var trimmed = line.Trim();
    if (trimmed.Length == 0) continue;

    JsonObject? msg;
    try
    {
        msg = JsonNode.Parse(trimmed)?.AsObject();
    }
    catch
    {
        Emit(new JsonObject
        {
            ["type"] = "warning",
            ["code"] = "bad_command",
            ["message"] = "Ignored malformed JSON command."
        });
        continue;
    }

    var type = (msg?["type"] as JsonValue)?.TryGetValue<string>(out var t) == true ? t : "";
    switch (type)
    {
        case "permissions.check":
            Emit(new JsonObject
            {
                ["type"] = "permissions.status",
                ["screen"] = "granted",
                ["accessibility"] = "granted",
                ["inputMonitoring"] = "granted",
                ["elevatedWarning"] = false
            });
            break;

        case "permissions.open":
            // Windows ordinary apps require no accessibility/screen permission grant.
            break;

        case "capture.start":
            activeSessionId = (msg?["sessionId"] as JsonValue)?.TryGetValue<string>(out var sid) == true ? sid : null;
            paused = false;
            seq = 0;
            sessionStartMs = NowMs();
            break;

        case "capture.pause":
            paused = true;
            break;

        case "capture.resume":
            paused = false;
            break;

        case "capture.addManualStep":
            if (activeSessionId is null || paused) break;
            seq += 1;
            Emit(new JsonObject
            {
                ["type"] = "step.captured",
                ["sessionId"] = activeSessionId,
                ["seq"] = seq,
                ["timestampMs"] = Math.Max(0, NowMs() - sessionStartMs),
                ["kind"] = "manual",
                ["appName"] = "Manual Step",
                ["elementRole"] = "manual",
                ["elementLabel"] = $"Step {seq}",
                ["isSecureField"] = false,
                ["confidence"] = 1.0,
                ["frameDiff"] = 1.0
            });
            break;

        case "capture.stop":
            if (activeSessionId is not null)
            {
                Emit(new JsonObject
                {
                    ["type"] = "stopped",
                    ["sessionId"] = activeSessionId,
                    ["totalEvents"] = seq
                });
            }
            activeSessionId = null;
            paused = false;
            break;

        default:
            Emit(new JsonObject
            {
                ["type"] = "warning",
                ["code"] = "unknown_command",
                ["message"] = $"Unknown command: {type}"
            });
            break;
    }
}

"""One-shot Claude calls send messages from src/prompts/, not strings in the code (review
2026-12-07 round 3, clean code)."""

from claude_agent_sdk import AssistantMessage, ResultMessage, TextBlock

from boady import commitmsg, identify
from boady.config import PROMPTS_DIR


class Client:
    def __init__(self, answer: str):
        self.answer = answer
        self.queries: list[str] = []

    async def connect(self):
        pass

    async def disconnect(self):
        pass

    async def query(self, text):
        self.queries.append(text)

    async def receive_response(self):
        yield AssistantMessage(content=[TextBlock(text=self.answer)], model="m")
        yield ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="x")


async def test_the_commit_message_request_is_the_prompt_file_with_stat_and_diff(tmp_path):
    made: list[Client] = []

    def factory(opts):
        made.append(Client("Update the blink rate"))
        return made[-1]

    stat, diff = " {{diff}}.py | 1 +", "+print('{{stat}} and {{diff}} are text here')\n"  # replaced once, never again
    assert await commitmsg.generate(stat, diff, tmp_path, None, factory) == "Update the blink rate"
    template = (PROMPTS_DIR / "tasks/commit_message_request.md").read_text().strip()
    head, _, rest = template.partition("{{stat}}")
    assert made[0].queries == [f"{head}{stat}{rest.replace('{{diff}}', diff)}".strip()]


async def test_the_identify_request_is_the_prompt_file(tmp_path):
    made: list[Client] = []

    def factory(opts):
        made.append(Client("RUNTIME: micropython\nVERSION: 1.29.0\nUID: E66038B713" + "\n"))
        return made[-1]

    try:
        await identify.identify(None, tmp_path, None, factory)
    except identify.IdentifyError:
        pass  # the answer's format is tested elsewhere
    assert made[0].queries == [(PROMPTS_DIR / "tasks/identify_board_request.md").read_text().strip()]

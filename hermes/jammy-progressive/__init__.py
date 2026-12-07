import inspect

from agent.context_compressor import ContextCompressor
from agent.context_engine import ContextEngine
from agent.model_metadata import estimate_messages_tokens_rough
from hermes_cli.config import load_config

from .policy import project_context


class ProgressiveCompressor(ContextCompressor):
    @property
    def name(self):
        return "jammy-progressive"

    def select_context(
        self, request_messages, *, conversation_messages=None, incoming_message=None, budget_tokens=0
    ):
        return project_context(request_messages, budget_tokens, estimate_messages_tokens_rough)


def register(ctx):
    if not callable(getattr(ContextEngine, "select_context", None)):
        raise RuntimeError("Jammy progressive context requires a Hermes release with ContextEngine.select_context")

    config = load_config().get("compression", {})
    options = {
        "threshold_percent": "threshold",
        "protect_first_n": "protect_first_n",
        "protect_last_n": "protect_last_n",
        "summary_target_ratio": "target_ratio",
        "abort_on_summary_failure": "abort_on_summary_failure",
        "model_thresholds": "model_thresholds",
        "threshold_tokens_cap": "threshold_tokens",
        "proactive_prune_tokens": "proactive_prune_tokens",
        "proactive_prune_min_result_chars": "proactive_prune_min_result_chars",
        "proactive_prune_min_reclaim_tokens": "proactive_prune_min_reclaim_tokens",
        "min_tail_user_messages": "min_tail_user_messages",
        "tail_mode": "tail_mode",
    }
    supported = inspect.signature(ContextCompressor.__init__).parameters
    kwargs = {
        option: config[key]
        for option, key in options.items()
        if isinstance(config, dict) and key in config and option in supported
    }
    ctx.register_context_engine(ProgressiveCompressor(model="", quiet_mode=True, **kwargs))

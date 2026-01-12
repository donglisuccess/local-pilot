from langchain_community.agent_toolkits.file_management import FileManagementToolkit
from langchain_openai import ChatOpenAI
from pydantic import SecretStr

file_tools = FileManagementToolkit(root_dir="D:/ai-agent/ai-agent-test1/temp").get_tools()

llm = ChatOpenAI(
    model="qwen3-max",
    base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",
    api_key=SecretStr("sk-xxxxx"),
    streaming=True
)
